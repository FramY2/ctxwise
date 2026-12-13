import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readFile,
  realpath,
  stat,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse as parsePath,
  relative,
  resolve,
  sep,
} from "node:path";

import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import {
  discoverGlobalGuidance,
  discoverProjectGuidance,
  guidanceConfigFromRecords,
} from "./guidance.js";

export type AuditSourceKind =
  | "config"
  | "project-config"
  | "profile"
  | "agents-guidance"
  | "agent-definition";

export interface AuditSource {
  kind: AuditSourceKind;
  contextRole: "prompt" | "configuration" | "on-demand";
  path: string;
  characters: number;
  estimatedTokens: number | null;
}

export interface AuditedSkill {
  name: string;
  path: string;
  descriptionCharacters: number;
  estimatedDiscoveryTokens: number;
  scriptCount: number;
}

export interface AuditedPlugin {
  name: string;
  version: string | null;
  path: string;
  skillCount: number;
}

export interface AuditFinding {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
  paths: string[];
}

export interface AuditReport {
  provenance: "estimated";
  sources: AuditSource[];
  skills: AuditedSkill[];
  plugins: AuditedPlugin[];
  mcpServers: string[];
  catalogDescriptionCharacters: number;
  estimatedKnownStartupTokens: number;
  findings: AuditFinding[];
}

export interface AuditOptions {
  codexHome: string;
  projectRoot: string;
  workingDirectory?: string;
}

export function resolveAuditPath(
  scopedPath: string,
  options: AuditOptions,
): string | null {
  const separator = scopedPath.indexOf("/");
  if (separator < 1) return null;
  const scope = scopedPath.slice(0, separator);
  const remainder = scopedPath.slice(separator + 1);
  const root =
    scope === "codex-home"
      ? resolve(options.codexHome)
      : scope === "project"
        ? resolve(options.projectRoot)
        : scope === "user"
          ? resolve(dirname(options.codexHome))
          : null;
  if (!root) return null;

  const candidate = resolve(root, ...remainder.split("/"));
  const relativeCandidate = relative(root, candidate);
  if (
    relativeCandidate === ".." ||
    relativeCandidate.startsWith(`..\\`) ||
    relativeCandidate.startsWith("../") ||
    isAbsolute(relativeCandidate)
  ) {
    return null;
  }
  return candidate;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function walk(
  root: string,
  predicate: (path: string, name: string) => boolean,
  depth = 5,
): Promise<string[]> {
  if (depth < 0 || !(await exists(root))) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    if ([".git", "node_modules", "dist", "coverage"].includes(entry.name))
      continue;
    const path = join(root, entry.name);
    if (entry.isFile() && predicate(path, entry.name)) files.push(path);
    if (entry.isDirectory())
      files.push(...(await walk(path, predicate, depth - 1)));
  }
  return files;
}

function portablePath(path: string): string {
  return path.replaceAll("\\", "/");
}

function sourcePath(path: string, root: string, scope: string): string {
  return `${scope}/${portablePath(relative(root, path))}`;
}

async function readSource(
  path: string,
  root: string,
  scope: string,
  kind: AuditSourceKind,
  selectedContent?: string,
): Promise<AuditSource> {
  const content = selectedContent ?? (await readFile(path, "utf8"));
  const contextRole =
    kind === "agents-guidance"
      ? "prompt"
      : kind === "agent-definition"
        ? "on-demand"
        : "configuration";
  return {
    kind,
    contextRole,
    path: sourcePath(path, root, scope),
    characters: content.length,
    estimatedTokens:
      contextRole === "prompt" ? Math.ceil(content.length / 4) : null,
  };
}

function parseFrontMatter(content: string): Record<string, unknown> {
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match?.[1]) return {};
  const parsed = parseYaml(match[1]);
  return parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>)
    : {};
}

async function countScripts(skillFile: string): Promise<number> {
  const scripts = join(skillFile, "..", "scripts");
  if (!(await exists(scripts))) return 0;
  return (await walk(scripts, () => true, 4)).length;
}

function normalizedDescription(value: string): string {
  return value.toLowerCase().replace(/\s+/g, " ").trim();
}

function collectConfigInventory(
  config: Record<string, unknown>,
  mcpServerNames: Set<string>,
  pluginStates: Map<string, boolean>,
): void {
  const mcp = config.mcp_servers;
  if (mcp && typeof mcp === "object") {
    for (const name of Object.keys(mcp)) mcpServerNames.add(name);
  }
  const plugins = config.plugins;
  if (plugins && typeof plugins === "object") {
    for (const [id, value] of Object.entries(plugins)) {
      const enabled =
        !value || typeof value !== "object"
          ? true
          : (value as Record<string, unknown>).enabled !== false;
      pluginStates.set(id, enabled);
    }
  }
}

interface PluginCandidate {
  name: string;
  root: string;
  version: string | null;
  versionDirectory: string;
}

function comparePluginCandidate(
  left: PluginCandidate,
  right: PluginCandidate,
): number {
  const leftBackup = /backup/i.test(left.versionDirectory);
  const rightBackup = /backup/i.test(right.versionDirectory);
  if (leftBackup !== rightBackup) return leftBackup ? -1 : 1;
  return left.versionDirectory.localeCompare(right.versionDirectory, "en", {
    numeric: true,
    sensitivity: "base",
  });
}

async function selectPluginCandidates(
  codexHome: string,
  pluginStates: Map<string, boolean>,
  findings: AuditFinding[],
): Promise<PluginCandidate[]> {
  const cacheRoot = join(codexHome, "plugins", "cache");
  const manifestFiles = (
    await walk(
      cacheRoot,
      (path, name) =>
        name === "plugin.json" &&
        portablePath(path).includes("/.codex-plugin/plugin.json"),
      7,
    )
  ).sort();
  const grouped = new Map<string, PluginCandidate[]>();

  for (const manifestPath of manifestFiles) {
    const segments = relative(cacheRoot, manifestPath).split(/[\\/]/);
    if (
      segments.length !== 5 ||
      segments[3] !== ".codex-plugin" ||
      segments[4] !== "plugin.json"
    ) {
      continue;
    }
    const [marketplace, directoryName, versionDirectory] = segments;
    try {
      const manifest = JSON.parse(
        await readFile(manifestPath, "utf8"),
      ) as Record<string, unknown>;
      if (typeof manifest.name !== "string") throw new Error("missing name");
      const id = `${directoryName}@${marketplace}`;
      const candidate: PluginCandidate = {
        name: manifest.name,
        root: dirname(dirname(manifestPath)),
        version: typeof manifest.version === "string" ? manifest.version : null,
        versionDirectory: versionDirectory ?? "",
      };
      grouped.set(id, [...(grouped.get(id) ?? []), candidate]);
    } catch {
      findings.push({
        code: "invalid-plugin-manifest",
        severity: "warning",
        message: "A cached plugin manifest is not valid JSON or lacks a name.",
        paths: [sourcePath(manifestPath, codexHome, "codex-home")],
      });
    }
  }

  const ids =
    pluginStates.size > 0
      ? [...pluginStates]
          .filter(([, enabled]) => enabled)
          .map(([id]) => id)
          .sort()
      : [...grouped.keys()].sort();
  const selected: PluginCandidate[] = [];
  for (const id of ids) {
    const candidates = grouped.get(id);
    if (!candidates || candidates.length === 0) {
      findings.push({
        code: "installed-plugin-missing",
        severity: "warning",
        message: `Configured plugin ${id} has no readable cache entry.`,
        paths: [],
      });
      continue;
    }
    selected.push([...candidates].sort(comparePluginCandidate).at(-1)!);
  }
  return selected;
}

function isWithin(root: string, path: string): boolean {
  const local = relative(root, path);
  return !isAbsolute(local) && !/^\.\.(?:[\\/]|$)/.test(local);
}

const INVALID_CODEX_HOME =
  "Codex home must be a local directory with an unambiguous path. Specify the target of a link directly.";

// The home is an operator-selected root, which may be on a different drive
// from the checkout. Validate its local volume and each component before
// any filesystem lookup. Never accept device paths or alternate streams.
function localHomePath(input: string): string {
  if (
    !input.trim() ||
    /^[\\/]{2}/.test(input) ||
    /^[a-z]:(?![\\/])/i.test(input) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input)
  )
    throw new Error(INVALID_CODEX_HOME);
  const absolute = resolve(input);
  const { root } = parsePath(absolute);
  if (process.platform === "win32" ? !/^[a-z]:\\$/i.test(root) : root !== "/")
    throw new Error(INVALID_CODEX_HOME);
  let directory = root;
  for (const component of absolute.slice(root.length).split(sep)) {
    const name = basename(component);
    if (
      !name ||
      name !== component ||
      name === "." ||
      name === ".." ||
      /[\\/:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
      (process.platform === "win32" &&
        (/[. ]$/.test(name) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))
    )
      throw new Error(INVALID_CODEX_HOME);
    const child = resolve(directory, name);
    if (!child.startsWith(join(directory, sep)) || dirname(child) !== directory)
      throw new Error(INVALID_CODEX_HOME);
    directory = child;
  }
  return directory;
}

// The operator chooses the home independently of the project. Its parent
// may have platform aliases (e.g. /var on macOS), but a redirected home
// must not select a different tree or a different user's sibling skills.
async function checkedCodexHome(
  input: string,
): Promise<{ home?: string; userRoot?: string }> {
  const selected = localHomePath(input);
  const parent = dirname(selected);
  const info = await lstat(selected).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw new Error(INVALID_CODEX_HOME);
  });
  // Keep the caller's spelling of the parent for overlapping project and
  // user skill roots (notably short Windows paths and macOS /var aliases).
  // User-level .agents/skills can exist before Codex creates its own home.
  if (!info) return { userRoot: parent };
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error(INVALID_CODEX_HOME);
  const directory = await realpath(selected);
  const expectedParent = await realpath(parent);
  if (
    !directory.startsWith(join(expectedParent, sep)) ||
    dirname(directory) !== expectedParent
  ) {
    throw new Error(INVALID_CODEX_HOME);
  }
  return { home: directory, userRoot: parent };
}

/** Read only a regular, direct child of the selected home. Never resolve a
 * symlink to inspect its target. Confirm the opened file is the one checked. */
async function readHomeToml(
  home: string,
  name: string,
  findings: AuditFinding[],
): Promise<string | undefined> {
  if (!/^(?:config|[^/\\:\x00-\x1f]+\.config)\.toml$/.test(name))
    return undefined;
  const path = resolve(home, name);
  if (!path.startsWith(home + sep) || dirname(path) !== home) return undefined;
  const skip = () => {
    findings.push({
      code: "unsafe-audit-file",
      severity: "warning",
      message:
        "A Codex configuration entry was not a regular file inside the selected home and was skipped.",
      paths: ["codex-home/" + name],
    });
    return undefined;
  };
  const before = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!before) return undefined;
  if (!before.isFile() || before.isSymbolicLink()) return skip();
  const physical = await realpath(path);
  if (!physical.startsWith(home + sep) || dirname(physical) !== home)
    return skip();
  const file = await open(
    physical,
    // A replacement FIFO between lstat and open must not stall the audit.
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const opened = await file.stat();
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    )
      return skip();
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

/** Without a Codex home, inspect project sources only. */
export async function auditCodexSurface(
  options: Omit<AuditOptions, "codexHome"> & { codexHome?: string },
): Promise<AuditReport> {
  const sources: AuditSource[] = [];
  const findings: AuditFinding[] = [];
  const { home, userRoot } = options.codexHome
    ? await checkedCodexHome(options.codexHome)
    : {};
  const mcpServerNames = new Set<string>();
  const pluginStates = new Map<string, boolean>();
  let userConfig: Record<string, unknown> = {};
  if (home) {
    const configPath = join(home, "config.toml");
    const content = await readHomeToml(home, "config.toml", findings);
    if (content !== undefined) {
      sources.push(
        await readSource(configPath, home, "codex-home", "config", content),
      );
      try {
        userConfig = parseToml(content) as Record<string, unknown>;
        collectConfigInventory(userConfig, mcpServerNames, pluginStates);
      } catch {
        findings.push({
          code: "invalid-config",
          severity: "error",
          message: "Codex user config is not valid TOML.",
          paths: [sourcePath(configPath, home, "codex-home")],
        });
      }
    }
  }
  const projectConfigPath = join(options.projectRoot, ".codex", "config.toml");
  let projectConfig: Record<string, unknown> = {};
  if (await exists(projectConfigPath)) {
    const content = await readFile(projectConfigPath, "utf8");
    sources.push(
      await readSource(
        projectConfigPath,
        options.projectRoot,
        "project",
        "project-config",
      ),
    );
    try {
      projectConfig = parseToml(content) as Record<string, unknown>;
      collectConfigInventory(projectConfig, mcpServerNames, pluginStates);
    } catch {
      findings.push({
        code: "invalid-config",
        severity: "error",
        message: "Codex project config is not valid TOML.",
        paths: [sourcePath(projectConfigPath, options.projectRoot, "project")],
      });
    }
  }

  let activePluginCandidates: PluginCandidate[] = [];
  const plugins: AuditedPlugin[] = [];
  if (home) {
    activePluginCandidates = await selectPluginCandidates(
      home,
      pluginStates,
      findings,
    );
    for (const candidate of activePluginCandidates) {
      const pluginSkills = await walk(
        join(candidate.root, "skills"),
        (_path, name) => name === "SKILL.md",
        5,
      );
      plugins.push({
        name: candidate.name,
        version: candidate.version,
        path: sourcePath(candidate.root, home, "codex-home"),
        skillCount: pluginSkills.length,
      });
    }

    const profileFiles = (
      await readdir(home, { withFileTypes: true }).catch(() => [])
    )
      .filter((entry) => entry.isFile() && entry.name.endsWith(".config.toml"))
      .map((entry) => entry.name);
    for (const name of profileFiles.sort()) {
      const content = await readHomeToml(home, name, findings);
      if (content !== undefined)
        sources.push(
          await readSource(
            join(home, name),
            home,
            "codex-home",
            "profile",
            content,
          ),
        );
    }

    const globalGuidance = await discoverGlobalGuidance(home);
    if (globalGuidance) {
      sources.push(
        await readSource(
          globalGuidance.path,
          home,
          "codex-home",
          "agents-guidance",
          globalGuidance.content,
        ),
      );
    }
  }
  const projectGuidance = await discoverProjectGuidance({
    projectRoot: options.projectRoot,
    workingDirectory: options.workingDirectory ?? options.projectRoot,
    config: guidanceConfigFromRecords([userConfig, projectConfig]),
  });
  for (const guidance of projectGuidance) {
    sources.push(
      await readSource(
        guidance.path,
        options.projectRoot,
        "project",
        "agents-guidance",
        guidance.content,
      ),
    );
  }

  const projectAgentFiles = await walk(
    join(options.projectRoot, ".codex", "agents"),
    (_path, name) => name.endsWith(".toml"),
    3,
  );
  for (const path of projectAgentFiles.sort()) {
    sources.push(
      await readSource(
        path,
        options.projectRoot,
        "project",
        "agent-definition",
      ),
    );
  }

  // Repository skill discovery follows the active path, never sibling packages.
  const projectRoot = resolve(options.projectRoot);
  const workingDirectory = resolve(options.workingDirectory ?? projectRoot);
  const skillRoots = new Set<string>([join(projectRoot, ".codex", "skills")]);
  for (
    let dir = isWithin(projectRoot, workingDirectory)
      ? workingDirectory
      : projectRoot;
    ;
    dir = dirname(dir)
  ) {
    skillRoots.add(join(dir, ".agents", "skills"));
    if (relative(projectRoot, dir) === "" || dirname(dir) === dir) break;
  }
  if (home) skillRoots.add(join(home, "skills"));
  if (userRoot) skillRoots.add(join(userRoot, ".agents", "skills"));
  for (const candidate of activePluginCandidates) {
    skillRoots.add(join(candidate.root, "skills"));
  }
  const skillFiles = await Promise.all(
    [...skillRoots].map((root) =>
      walk(root, (_path, name) => name === "SKILL.md", 5),
    ),
  );
  const skills: AuditedSkill[] = [];
  const descriptions = new Map<string, string[]>();
  const skillNames = new Map<string, string[]>();
  for (const path of [...new Set(skillFiles.flat())].sort()) {
    const content = await readFile(path, "utf8");
    const displayPath =
      !userRoot || isWithin(projectRoot, path)
        ? sourcePath(path, projectRoot, "project")
        : home && isWithin(home, path)
          ? sourcePath(path, home, "codex-home")
          : sourcePath(path, userRoot, "user");
    let metadata: Record<string, unknown> = {};
    try {
      metadata = parseFrontMatter(content);
    } catch {
      findings.push({
        code: "invalid-skill-metadata",
        severity: "warning",
        message: "A skill has invalid YAML frontmatter.",
        paths: [displayPath],
      });
    }
    const description =
      typeof metadata.description === "string"
        ? metadata.description.trim()
        : "";
    const name =
      typeof metadata.name === "string" && metadata.name.trim()
        ? metadata.name.trim()
        : basename(join(path, ".."));
    skills.push({
      name,
      path: displayPath,
      descriptionCharacters: description.length,
      estimatedDiscoveryTokens: Math.ceil(
        (name.length + description.length) / 4,
      ),
      scriptCount: await countScripts(path),
    });
    skillNames.set(name, [...(skillNames.get(name) ?? []), displayPath]);
    if (description) {
      const key = normalizedDescription(description);
      descriptions.set(key, [...(descriptions.get(key) ?? []), displayPath]);
    }
  }

  for (const paths of descriptions.values()) {
    if (paths.length > 1) {
      findings.push({
        code: "duplicate-skill-description",
        severity: "warning",
        message:
          "Multiple skills advertise the same description and may create ambiguous startup context.",
        paths,
      });
    }
  }
  for (const [name, paths] of skillNames) {
    if (paths.length > 1) {
      findings.push({
        code: "duplicate-skill-name",
        severity: "warning",
        message: `Skill name ${name} resolves to multiple active paths and cannot be selected safely by name.`,
        paths,
      });
    }
  }
  const catalogDescriptionCharacters = skills.reduce(
    (sum, skill) => sum + skill.name.length + skill.descriptionCharacters,
    0,
  );
  if (catalogDescriptionCharacters > 8_000) {
    findings.push({
      code: "skill-catalog-budget",
      severity: "warning",
      message: `Skill catalog metadata uses ${catalogDescriptionCharacters} characters, above CtxWise's default 8,000-character discovery budget.`,
      paths: skills.map((skill) => skill.path),
    });
  }
  if (mcpServerNames.size > 0) {
    findings.push({
      code: "unmeasured-mcp-schemas",
      severity: "info",
      message:
        "MCP server names are inventoried, but their runtime tool-schema tokens are not included in the known startup estimate.",
      paths: [],
    });
  }

  return {
    provenance: "estimated",
    sources,
    skills,
    plugins,
    mcpServers: [...mcpServerNames].sort(),
    catalogDescriptionCharacters,
    estimatedKnownStartupTokens:
      sources.reduce((sum, source) => sum + (source.estimatedTokens ?? 0), 0) +
      skills.reduce((sum, skill) => sum + skill.estimatedDiscoveryTokens, 0),
    findings,
  };
}
