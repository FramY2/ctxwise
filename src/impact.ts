import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { posix } from "node:path";

import {
  DEFAULT_PROJECT_DOC_MAX_BYTES,
  guidanceCandidateFilenames,
} from "./guidance.js";
import {
  readImpactTrees,
  safeGitPath,
  type GuidanceTree,
  type ImpactBlob,
} from "./impact-git.js";

export interface ImpactOptions {
  projectRoot: string;
  base: string;
  head?: string;
  maxBytes?: number;
  fallbackFilenames?: string[];
}

export interface ImpactDocument {
  path: string;
  bytes: number | null;
  loadedBytes: number | null;
  firstOmittedLine: number | null;
  status: "full" | "truncated" | "excluded" | "shadowed" | "empty" | "unknown";
}

export interface ImpactSnapshot {
  coverage: "complete" | "unknown";
  usedBytes: number | null;
  omittedBytes: number | null;
  documents: ImpactDocument[];
}

export interface ImpactScope {
  directory: string;
  changedPaths: string[];
  before: ImpactSnapshot;
  after: ImpactSnapshot;
  regression: boolean;
  fix: boolean;
  reasons: string[];
}

export interface ImpactReport {
  base: string;
  head: string;
  maxBytes: number;
  fallbackFilenames: string[];
  coverage: "complete" | "unknown";
  hasRegressions: boolean;
  hasFixes: boolean;
  summary: {
    scopes: number;
    changed: number;
    regressions: number;
    fixes: number;
    unknown: number;
  };
  scopes: ImpactScope[];
  warnings: string[];
}

function firstOmittedLine(data: Buffer, loaded: number): number {
  let line = 1;
  for (let i = 0; i < loaded; i++) if (data[i] === 10) line++;
  return line;
}

// Model discoverProjectGuidance over raw Git bytes. Empty selections do not
// consume the cap, and an override always takes priority in its own directory.
function snapshotReader(
  tree: GuidanceTree,
  blobs: Map<string, ImpactBlob>,
  maxBytes: number,
) {
  const cache = new Map<string, ImpactSnapshot>();
  const empty: ImpactSnapshot = {
    coverage: "complete",
    usedBytes: 0,
    omittedBytes: 0,
    documents: [],
  };
  function snapshot(directory: string): ImpactSnapshot {
    const cached = cache.get(directory);
    if (cached) return cached;
    const parent =
      directory === "." ? empty : snapshot(posix.dirname(directory));
    const entries = tree.get(directory);
    if (!entries) return parent;
    const result: ImpactSnapshot = {
      ...parent,
      documents: [...parent.documents],
    };
    for (const [index, entry] of entries.entries()) {
      const blob = entry.regular ? blobs.get(entry.oid) : undefined;
      const doc: ImpactDocument = {
        path: entry.path,
        bytes: blob?.bytes ?? null,
        loadedBytes: 0,
        firstOmittedLine: null,
        status: "shadowed",
      };
      result.documents.push(doc);
      if (index > 0) {
        if (blob?.empty) doc.status = "empty";
        continue;
      }
      if (
        !blob?.data ||
        result.usedBytes === null ||
        result.omittedBytes === null
      ) {
        doc.status = "unknown";
        doc.loadedBytes = null;
        result.coverage = "unknown";
        result.usedBytes = result.omittedBytes = null;
        continue;
      }
      const data = blob.data;
      let loaded = Math.min(data.length, maxBytes - result.usedBytes);
      if (!data.toString("utf8", 0, loaded).trim()) {
        if (loaded === data.length || blob.empty) {
          doc.status = "empty";
          continue;
        }
        // The entire prefix was whitespace. The loader skips this document
        // without consuming the remaining budget, despite nonempty text later.
        loaded = 0;
      }
      doc.loadedBytes = loaded;
      result.usedBytes += loaded;
      result.omittedBytes += data.length - loaded;
      doc.status =
        loaded === data.length ? "full" : loaded ? "truncated" : "excluded";
      if (loaded < data.length)
        doc.firstOmittedLine = firstOmittedLine(data, loaded);
    }
    cache.set(directory, result);
    return result;
  }
  return snapshot;
}

function omitted(doc: ImpactDocument) {
  return doc.status === "truncated" || doc.status === "excluded"
    ? doc.bytes! - doc.loadedBytes!
    : 0;
}

// Compare each document separately. Restoring one nested file must never
// cancel out a new loss in another file on the same chain.
function compare(
  directory: string,
  changedPaths: string[],
  before: ImpactSnapshot,
  after: ImpactSnapshot,
  maxBytes: number,
): ImpactScope {
  const scope: ImpactScope = {
    directory,
    changedPaths,
    before,
    after,
    regression: false,
    fix: false,
    reasons: [],
  };
  if (before.coverage === "unknown" || after.coverage === "unknown") {
    scope.reasons.push("unknown");
    return scope;
  }
  if (!maxBytes) {
    scope.reasons.push("guidance-disabled");
    return scope;
  }
  const old = new Map(before.documents.map((doc) => [doc.path, doc]));
  const next = new Map(after.documents.map((doc) => [doc.path, doc]));
  const restored = new Set<string>();
  const reasons = new Set<string>();
  for (const doc of after.documents) {
    const previous = old.get(doc.path);
    if (doc.status === "shadowed") {
      if (
        ((!previous || previous.status === "empty") && doc.bytes) ||
        (previous && previous.status !== "shadowed" && previous.loadedBytes)
      ) {
        reasons.add("newly-shadowed");
        scope.regression = true;
      }
      continue;
    }
    if (previous?.status === "shadowed" && doc.loadedBytes) {
      restored.add(posix.dirname(doc.path));
      reasons.add("unshadowed");
      scope.fix = true;
    }
    if (previous?.loadedBytes && doc.status === "empty") {
      reasons.add("emptied");
      scope.regression = true;
      continue;
    }
    // A shorter file can be fully excluded even when fewer total bytes
    // are omitted. Detect the visibility transition before comparing sizes.
    if (previous?.loadedBytes && doc.status === "excluded") {
      scope.regression = true;
      reasons.add("newly-excluded");
      continue;
    }
    if (previous?.status === "excluded" && doc.loadedBytes) {
      scope.fix = true;
      reasons.add("visibility-restored");
      continue;
    }
    const delta = omitted(doc) - (previous ? omitted(previous) : 0);
    if (delta > 0) {
      scope.regression = true;
      reasons.add("more-omitted");
    } else if (delta < 0) {
      scope.fix = true;
      reasons.add("less-omitted");
    }
  }
  for (const doc of before.documents) {
    if (
      doc.loadedBytes &&
      !next.has(doc.path) &&
      !restored.has(posix.dirname(doc.path))
    ) {
      scope.regression = true;
      reasons.add("removed");
    }
  }
  scope.reasons = reasons.size ? [...reasons] : ["guidance-changed"];
  return scope;
}

/** Compare committed project guidance only, with the same explicit settings on both sides. */
export async function analyzeImpact(
  options: ImpactOptions,
): Promise<ImpactReport> {
  const maxBytes = options.maxBytes ?? DEFAULT_PROJECT_DOC_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw new Error("maxBytes must be a non-negative safe integer.");
  const fallbacks = options.fallbackFilenames ?? [];
  if (
    fallbacks.length > 32 ||
    fallbacks.some(
      (name) =>
        !safeGitPath(name) ||
        name.includes("/") ||
        name !== name.trim() ||
        Buffer.byteLength(name) > 255,
    )
  )
    throw new Error(
      "Use at most 32 safe fallback filenames without path separators.",
    );
  const names = guidanceCandidateFilenames(fallbacks);
  const trees = await readImpactTrees(
    options.projectRoot,
    options.base,
    options.head ?? "HEAD",
    names,
  );
  return compareTrees(trees, maxBytes, names);
}

/** Compare two root-only AGENTS.md snapshots in memory. The caller must
 * verify the origin of the bytes and supply the matching full Git IDs. */
export function analyzeRootGuidance(input: {
  base: string;
  head: string;
  before: Buffer;
  after: Buffer;
}): ImpactReport {
  const { base, head } = input;
  if (![base, head].every((id) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(id)))
    throw new Error("Provide full Git revision IDs for the root documents.");
  const blobs = new Map<string, ImpactBlob>();
  const root = (data: Buffer): GuidanceTree => {
    if (data.length > 1024 * 1024 || data.includes(0) || !isUtf8(data))
      throw new Error("Expected UTF-8 root documents up to 1 MiB.");
    const oid = createHash("sha256").update(data).digest("hex");
    blobs.set(oid, {
      data,
      bytes: data.length,
      empty: !data.toString("utf8").trim(),
    });
    return new Map([[".", [{ path: "AGENTS.md", oid, regular: true }]]]);
  };
  return compareTrees(
    {
      base,
      head,
      before: root(input.before),
      after: root(input.after),
      blobs,
      warnings: new Set<string>(),
    },
    DEFAULT_PROJECT_DOC_MAX_BYTES,
    guidanceCandidateFilenames([]),
  );
}

/** Same fixture as scripts/replay-impact.mjs, without Git or a working tree. */
export function demoImpact(): ImpactReport {
  const blobs = new Map<string, ImpactBlob>();
  const tree = (rootBytes: number): GuidanceTree => {
    const result: GuidanceTree = new Map();
    for (const [directory, bytes] of [
      [".", rootBytes],
      ["services/billing", 1536],
      ["services/search", 900],
    ] as const) {
      const path = posix.join(directory, "AGENTS.md");
      const data = Buffer.alloc(bytes, directory === "." ? "a" : "b");
      const oid = createHash("sha256").update(data).digest("hex");
      blobs.set(oid, { data, bytes, empty: false });
      result.set(directory, [{ path, oid, regular: true }]);
    }
    return result;
  };
  return compareTrees(
    {
      base: "demo-before",
      head: "demo-after",
      before: tree(30720),
      after: tree(31744),
      blobs,
      warnings: new Set<string>(),
    },
    DEFAULT_PROJECT_DOC_MAX_BYTES,
    guidanceCandidateFilenames([]),
  );
}

function compareTrees(
  {
    base,
    head,
    before,
    after,
    blobs,
    warnings,
  }: Awaited<ReturnType<typeof readImpactTrees>>,
  maxBytes: number,
  names: string[],
): ImpactReport {
  const prior = snapshotReader(before, blobs, maxBytes);
  const current = snapshotReader(after, blobs, maxBytes);
  const directories = new Set([".", ...before.keys(), ...after.keys()]);
  const identities = (tree: GuidanceTree) => {
    const files = new Map<string, string>();
    for (const entries of tree.values()) {
      for (const entry of entries)
        files.set(entry.path, `${entry.regular}:${entry.oid}`);
    }
    return files;
  };
  const previousFiles = identities(before);
  const nextFiles = identities(after);
  const scopes: ImpactScope[] = [];
  const summary = {
    scopes: directories.size,
    changed: 0,
    regressions: 0,
    fixes: 0,
    unknown: 0,
  };
  let documentCount = 0;
  for (const directory of [...directories].sort()) {
    const left = prior(directory);
    const right = current(directory);
    const unknown = left.coverage === "unknown" || right.coverage === "unknown";
    const paths = new Set(
      [...left.documents, ...right.documents].map((doc) => doc.path),
    );
    const changedPaths = [...paths].filter(
      (path) => previousFiles.get(path) !== nextFiles.get(path),
    );
    if (changedPaths.length) summary.changed++;
    if (!changedPaths.length && !unknown) continue;
    documentCount += left.documents.length + right.documents.length;
    if (documentCount > 32_768)
      throw new Error(
        "Git guidance comparison exceeds the supported resource limits.",
      );
    const scope = compare(directory, changedPaths, left, right, maxBytes);
    scopes.push(scope);
    if (scope.regression) summary.regressions++;
    if (scope.fix) summary.fixes++;
    if (unknown) summary.unknown++;
  }
  if (summary.unknown)
    warnings.add(
      "Cannot model selected symlinks, missing objects, non-UTF-8, NUL-containing or over-1-MiB guidance. Affected comparisons are unknown.",
    );
  return {
    base,
    head,
    maxBytes,
    fallbackFilenames: names.slice(2),
    coverage: warnings.size ? "unknown" : "complete",
    hasRegressions: summary.regressions > 0,
    hasFixes: summary.fixes > 0,
    summary,
    scopes,
    warnings: [...warnings],
  };
}

function render(report: ImpactReport, markdown: boolean) {
  const { summary } = report;
  const reasonLabel: Record<string, string> = {
    "guidance-changed": "instructions changed",
    "guidance-disabled": "loading disabled",
    "newly-shadowed": "file hidden by another instruction file",
    "newly-excluded": "previously visible file now completely excluded",
    "visibility-restored": "previously excluded file visible again",
    unshadowed: "previously hidden file is active",
    "more-omitted": "additional truncation",
    "less-omitted": "less truncation",
    removed: "active file removed",
    emptied: "active file emptied",
    unknown: "comparison unavailable",
  };
  const code = (path: string) =>
    markdown ? "`" + path.replaceAll("`", "%60") + "`" : path;
  const lines = [
    (markdown ? "## " : "") + "CtxWise Context Impact",
    "",
    `${report.base.slice(0, 12)} → ${report.head.slice(0, 12)} · ${report.maxBytes} byte limit · coverage ${report.coverage}`,
    "",
    `${summary.changed}/${summary.scopes} ${summary.scopes === 1 ? "scope" : "scopes"} changed · ${summary.regressions} ${summary.regressions === 1 ? "regression" : "regressions"} · ${summary.fixes} ${summary.fixes === 1 ? "fix" : "fixes"} · ${summary.unknown} unknown`,
    "",
    ...report.warnings.map((warning) => `Warning — ${warning}`),
  ];
  const priority = (scope: ImpactScope) =>
    scope.regression
      ? 0
      : scope.reasons.includes("unknown")
        ? 1
        : scope.fix
          ? 2
          : 3;
  const scopes = [...report.scopes].sort((a, b) => priority(a) - priority(b));
  for (const scope of scopes.slice(0, 40)) {
    const { before, after } = scope;
    const delta =
      before.omittedBytes !== null && after.omittedBytes !== null
        ? after.omittedBytes - before.omittedBytes
        : 0;
    const reasons = scope.reasons.map((reason) => {
      if (
        (reason === "more-omitted" && delta > 0) ||
        (reason === "less-omitted" && delta < 0)
      ) {
        return `${Math.abs(delta)} ${delta > 0 ? "more" : "fewer"} ${Math.abs(delta) === 1 ? "byte" : "bytes"} omitted`;
      }
      return reasonLabel[reason] ?? reason;
    });
    lines.push(
      `- ${code(scope.directory)} · ${reasons.join(", ")} · ${before.usedBytes ?? "?"} → ${after.usedBytes ?? "?"} bytes included · ${before.omittedBytes ?? "?"} → ${after.omittedBytes ?? "?"} omitted`,
    );
    const old = new Map(before.documents.map((doc) => [doc.path, doc]));
    const next = new Map(after.documents.map((doc) => [doc.path, doc]));
    const detail = (doc?: ImpactDocument) => {
      if (!doc) return "absent";
      const line =
        doc.firstOmittedLine === null
          ? ""
          : `, first omitted line ${doc.firstOmittedLine}`;
      return `${doc.status} ${doc.loadedBytes ?? "?"}/${doc.bytes ?? "?"}${line}`;
    };
    for (const path of new Set([...old.keys(), ...next.keys()])) {
      const left = detail(old.get(path));
      const right = detail(next.get(path));
      if (
        left !== right ||
        scope.changedPaths.includes(path) ||
        next.get(path)?.status === "unknown"
      )
        lines.push(`  - ${code(path)} · ${left} → ${right}`);
    }
  }
  if (scopes.length > 40)
    lines.push(`… ${scopes.length - 40} further scopes in JSON output.`);
  let bytes = 0;
  for (const [index, line] of lines.entries()) {
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > 64 * 1024) {
      lines.splice(
        index,
        lines.length - index,
        "… See JSON output for the full comparison.",
      );
      break;
    }
  }
  return lines.join("\n").trimEnd() + "\n";
}

export function renderImpactText(report: ImpactReport): string {
  return render(report, false);
}

export function renderImpactMarkdown(report: ImpactReport): string {
  return render(report, true);
}
