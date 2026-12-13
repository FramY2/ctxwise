import { execFile } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { dirname, posix, resolve } from "node:path";

const MiB = 1024 * 1024;
const MAX_TREE_BYTES = 16 * MiB;
const MAX_BLOB_BYTES = MiB;
const MAX_TOTAL_BYTES = 16 * MiB;
const OID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const LIMIT_ERROR =
  "Git guidance comparison exceeds the supported resource limits.";

export interface GuidanceEntry {
  path: string;
  oid: string;
  regular: boolean;
}

export type GuidanceTree = Map<string, GuidanceEntry[]>;

export interface ImpactBlob {
  bytes: number | null;
  data: Buffer | null;
  empty?: boolean;
}

export function safeGitPath(path: string): boolean {
  return (
    Buffer.byteLength(path) <= 1024 &&
    !/[\\:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function validateRevision(value: string) {
  // No options, reflog searches, path expressions, ranges or revision sets.
  if (
    value.length > 256 ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*(?:[~^][0-9]{0,5})*$/.test(value) ||
    value.includes("..") ||
    value.includes("//")
  ) {
    throw new Error("Expected a Git revision, branch name or commit ID.");
  }
}

// Only Git plumbing. Never check out a tree, invoke filters or follow symlinks.
function git(
  root: string,
  args: string[],
  maxBuffer: number,
  input = "",
): Promise<Buffer> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  return new Promise((resolveOutput, reject) => {
    const child = execFile(
      "git",
      [
        "--no-pager",
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-C",
        root,
        ...args,
      ],
      {
        // Keep Windows executable lookup out of the repository being reviewed.
        cwd: dirname(process.execPath),
        encoding: "buffer",
        maxBuffer,
        timeout: 15_000,
        windowsHide: true,
        shell: false,
        env: {
          ...env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_ALLOW_PROTOCOL: "",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
                ? LIMIT_ERROR
                : "Cannot read Git revisions or objects. Check the repository and fetch both commits locally.",
            ),
          );
        } else resolveOutput(stdout);
      },
    );
    // The callback above reports failure if Git exits before consuming stdin.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

async function commitId(root: string, ref: string): Promise<string> {
  const bytes = await git(
    root,
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    4096,
  );
  const oid = bytes.toString("utf8").trim();
  if (!OID.test(oid))
    throw new Error("Git did not resolve a single commit ID.");
  return oid;
}

async function readTree(
  root: string,
  sha: string,
  names: string[],
  warnings: Set<string>,
) {
  const rows = await git(
    root,
    ["ls-tree", "-r", "-z", "--full-tree", sha],
    MAX_TREE_BYTES,
  );
  const tree: GuidanceTree = new Map();
  let count = 0;
  let start = 0;
  while (start < rows.length) {
    const end = rows.indexOf(0, start);
    if (end < 0) throw new Error("Invalid Git tree record.");
    const row = rows.subarray(start, end);
    start = end + 1;
    const split = row.indexOf(9);
    const rawPath = row.subarray(split + 1);
    const path = rawPath.toString("utf8");
    const name = posix.basename(path);
    if (!names.includes(name)) continue;
    if (split < 0 || !isUtf8(rawPath) || !safeGitPath(path)) {
      warnings.add(
        "A guidance path cannot be safely represented and was skipped.",
      );
      continue;
    }
    const [mode, type, oid] = row
      .subarray(0, split)
      .toString("ascii")
      .split(" ");
    if (!oid || !OID.test(oid))
      throw new Error("Invalid Git object identifier.");
    const directory = posix.dirname(path);
    const entries = tree.get(directory) ?? [];
    if (++count > 2048 || path.split("/").length > 64)
      throw new Error(LIMIT_ERROR);
    entries.push({
      path,
      oid,
      regular: type === "blob" && (mode === "100644" || mode === "100755"),
    });
    tree.set(directory, entries);
  }
  const rank = (entry: GuidanceEntry) =>
    names.indexOf(posix.basename(entry.path));
  for (const entries of tree.values())
    entries.sort((a, b) => rank(a) - rank(b));
  return tree;
}

async function readBlobs(root: string, ids: string[]) {
  const blobs = new Map<string, ImpactBlob>();
  if (ids.length === 0) return blobs;
  // Check sizes first. Never stream an oversized object into a parser.
  const sizes = await git(
    root,
    ["cat-file", "--batch-check"],
    MiB,
    ids.join("\n") + "\n",
  );
  const lines = sizes.toString("ascii").split("\n");
  const selected: string[] = [];
  let total = 0;
  for (const [index, oid] of ids.entries()) {
    const [id, type, value] = (lines[index] ?? "").split(" ");
    const bytes = Number(value);
    if (
      id !== oid ||
      type !== "blob" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    ) {
      blobs.set(oid, { bytes: null, data: null });
      continue;
    }
    blobs.set(oid, { bytes, data: null });
    if (bytes > MAX_BLOB_BYTES) continue;
    total += bytes;
    if (total > MAX_TOTAL_BYTES) throw new Error(LIMIT_ERROR);
    selected.push(oid);
  }
  if (!selected.length) return blobs;
  const data = await git(
    root,
    ["cat-file", "--batch"],
    total + MiB,
    selected.join("\n") + "\n",
  );
  let start = 0;
  for (const oid of selected) {
    const blob = blobs.get(oid)!;
    const header = `${oid} blob ${blob.bytes}\n`;
    const offset = start + header.length;
    const end = offset + blob.bytes!;
    if (data.toString("ascii", start, offset) !== header || data[end] !== 10) {
      throw new Error("Invalid Git blob record.");
    }
    const body = data.subarray(offset, end);
    if (!body.includes(0) && isUtf8(body)) {
      blob.data = body;
      // Check each unique blob once, including hidden placeholder files.
      blob.empty = !body.toString("utf8").trim();
    }
    start = end + 1;
  }
  return blobs;
}

export async function readImpactTrees(
  projectRoot: string,
  baseRef: string,
  headRef: string,
  names: string[],
) {
  validateRevision(baseRef);
  validateRevision(headRef);
  const root = resolve(projectRoot);
  const base = await commitId(root, baseRef);
  const head = await commitId(root, headRef);
  const warnings = new Set<string>();
  const before = await readTree(root, base, names, warnings);
  const after =
    base === head ? before : await readTree(root, head, names, warnings);
  const ids = new Set<string>();
  for (const tree of [before, after]) {
    for (const entries of tree.values()) {
      for (const entry of entries) if (entry.regular) ids.add(entry.oid);
    }
  }
  const blobs = await readBlobs(root, [...ids]);
  return { base, head, before, after, blobs, warnings };
}
