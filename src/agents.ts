import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

import { auditCodexSurface, type AuditReport } from "./audit.js";
import { agentAuditFiles } from "./agent-audit-files.js";
import { parseJsonc } from "./mcp-xray.js";
import {
  denyEntriesProtectClaudeSettings,
  extractPermissionsDenyList,
  hasPreToolUseHook,
  isMcpServerDisabled,
  parseMcpConfigServers,
} from "./shield.js";

export type SupportedAgentId = "claude" | "codex" | "cursor";

/** Companion clients whose context files are tracked outside the three primary agents. */
export type CompanionAgentId = "gemini" | "copilot";

export interface AgentSurfaceFile {
  agent: SupportedAgentId | CompanionAgentId;
  kind:
    | "guidance"
    | "skill"
    | "command"
    | "rule"
    | "mcp-config"
    | "memory"
    | "settings";
  path: string;
  characters: number;
  estimatedTokens: number;
  /**
   * Active (non-disabled) server names for `mcp-config` files. Absent when the
   * inventory of `.mcp.json` or `.cursor/mcp.json` is unknown. In those two
   * files, an empty array is a known empty inventory.
   */
  mcpServers?: string[];
  /** Present when `.mcp.json` or `.cursor/mcp.json` could not be read in full. */
  mcpInventoryStatus?: "unknown" | "partial";
}

export interface AgentSurfaceSummary {
  agent: SupportedAgentId;
  files: number;
  estimatedStartupTokens: number;
  sources: AgentSurfaceFile[];
}

export interface ClaudeSettingsHygiene {
  settingsFiles: string[];
  misplacedMcpServersPaths: string[];
  disableClaudeAiConnectors: boolean;
  deniedMcpServers: string[];
  disableAllHooksPaths: string[];
  hasPreToolUseMcpGuard: boolean;
  protectsClaudeSettingsInDeny: boolean;
  autoMemoryFiles: string[];
}

export interface MultiAgentReport {
  provenance: "estimated";
  agents: Record<SupportedAgentId, AgentSurfaceSummary>;
  parityStatus: "synced" | "diverged" | "single-agent" | "missing";
  compressionPotentialTokens: number;
  claudeHygiene: ClaudeSettingsHygiene;
  companionSources: AgentSurfaceFile[];
  recommendations: string[];
}

export interface CompressionResult {
  originalCharacters: number;
  compressedCharacters: number;
  originalTokens: number;
  compressedTokens: number;
  savedTokens: number;
  savedPercent: number;
  content: string;
}

export interface SyncAgentResult {
  sourcePath: string;
  writtenTargets: Array<{
    target: SupportedAgentId;
    path: string;
    estimatedTokens: number;
    savedTokens: number;
    action: "create" | "replace" | "unchanged";
    backupPath?: string;
  }>;
  /** Existing destinations that require an explicit source before writing. */
  conflicts: string[];
  dryRun: boolean;
}

export function compressMarkdownGuidance(content: string): CompressionResult {
  const originalCharacters = content.length;
  const originalTokens = Math.ceil(originalCharacters / 4);

  // Preserve the original line endings and meaningful trailing spaces.
  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const kept: string[] = [];
  let fence: string | undefined;
  let htmlEnd: string | undefined;
  let frontmatter = false;
  let previousBlank = false;
  let indented = false;
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r?\n$/, "");
    const blank = line === "";
    const wasBlank = previousBlank;
    previousBlank = blank;
    if (index === 0 && /^\uFEFF?---\s*$/.test(line)) {
      frontmatter = true;
    } else if (frontmatter) {
      if (/^(---|\.\.\.)\s*$/.test(line)) frontmatter = false;
    } else if (fence) {
      const marker = /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (marker?.startsWith(fence)) {
        fence = undefined;
      }
    } else if (htmlEnd) {
      if (line.toLowerCase().includes(htmlEnd)) htmlEnd = undefined;
    } else {
      const opening = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
      const html = /<!--|<(pre|script|style|textarea)\b/i.exec(line);
      if (opening) {
        fence = opening;
      } else if (html) {
        const closing = html[1] ? "</" + html[1].toLowerCase() + ">" : "-->";
        if (!line.toLowerCase().includes(closing, html.index + html[0].length))
          htmlEnd = closing;
      } else if (blank) {
        if (wasBlank && !indented) continue;
      } else {
        indented = /^( {4}|\t)/.test(line);
        // Only consecutive, identical plain bullets within one list.
        // Leave checklists and bullets with continuation text or children alone.
        if (
          /^[-*] [^\s\[].{20,}$/.test(line) &&
          line === lines[index + 1]?.replace(/\r?\n$/, "") &&
          (!lines[index + 2] || /^(?:[-*] |\r?\n)/.test(lines[index + 2]!))
        ) {
          continue;
        }
      }
    }
    kept.push(raw);
  }
  const finalContent = kept.join("");
  const compressedCharacters = finalContent.length;
  const compressedTokens = Math.ceil(compressedCharacters / 4);
  const savedTokens = Math.max(0, originalTokens - compressedTokens);
  const savedPercent =
    originalTokens > 0
      ? Number(((savedTokens / originalTokens) * 100).toFixed(1))
      : 0;

  return {
    originalCharacters,
    compressedCharacters,
    originalTokens,
    compressedTokens,
    savedTokens,
    savedPercent,
    content: finalContent,
  };
}

function normalizeForParity(content: string): string {
  return content
    .replace(/^<!--\s*ctxwise-synced.*?-->\r?\n?/gim, "")
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/m, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractDeniedMcpServerNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    const names: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        names.push(item.trim());
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        const name = record.serverName ?? record.name ?? record.server;
        if (typeof name === "string" && name.trim()) {
          names.push(name.trim());
        }
      }
    }
    return names;
  }
  if (value && typeof value === "object") {
    return Object.keys(value as Record<string, unknown>);
  }
  return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function projectMcpInventory(
  bytes: Buffer,
  raw: string,
): Pick<AgentSurfaceFile, "mcpServers" | "mcpInventoryStatus"> {
  const unknown = { mcpInventoryStatus: "unknown" } as const;
  // Replacement characters from a lossy decode must never become server names.
  if (!isUtf8(bytes)) return unknown;
  let config: unknown;
  try {
    config = parseJsonc(raw.replace(/^\uFEFF/, ""), { requireComplete: true });
  } catch {
    return unknown;
  }
  if (!isRecord(config)) return unknown;
  if (Object.keys(config).length === 0) return { mcpServers: [] };
  const servers = Object.hasOwn(config, "mcpServers")
    ? config.mcpServers
    : config.servers;
  if (!isRecord(servers)) return unknown;

  const mcpServers: string[] = [];
  let incomplete = false;
  for (const [name, server] of Object.entries(servers)) {
    if (!name.trim() || !isRecord(server)) {
      incomplete = true;
      continue;
    }
    if (!isMcpServerDisabled(server)) mcpServers.push(name);
  }
  if (!incomplete) return { mcpServers };
  return mcpServers.length
    ? { mcpServers, mcpInventoryStatus: "partial" }
    : unknown;
}

export async function auditMultiAgentSurface(options: {
  projectRoot: string;
  claudeHome?: string;
  codexHome?: string;
  workingDirectory?: string;
  /** Reuse the audit already performed for a budget over the same scope. */
  codexAudit?: AuditReport;
}): Promise<MultiAgentReport> {
  const project = await agentAuditFiles(options.projectRoot, "Project root");
  const root = project.root;
  const claudeSources: AgentSurfaceFile[] = [];
  const codexSources: AgentSurfaceFile[] = [];
  const cursorSources: AgentSurfaceFile[] = [];
  const companionSources: AgentSurfaceFile[] = [];

  const claudeHygiene: ClaudeSettingsHygiene = {
    settingsFiles: [],
    misplacedMcpServersPaths: [],
    disableClaudeAiConnectors: false,
    deniedMcpServers: [],
    disableAllHooksPaths: [],
    hasPreToolUseMcpGuard: false,
    protectsClaudeSettingsInDeny: false,
    autoMemoryFiles: [],
  };

  let potentialSavings = 0;

  const addFile = async (
    bucket: AgentSurfaceFile[],
    agent: AgentSurfaceFile["agent"],
    kind: AgentSurfaceFile["kind"],
    fullPath: string,
    displayPrefix = "project",
    files = project,
    baseDir = files.root,
  ) => {
    const bytes = await files.readBytes(fullPath);
    if (!bytes) return;
    const raw = bytes.toString("utf8");
    const budgetMcp =
      kind === "mcp-config" && (agent === "claude" || agent === "cursor");
    const blank = !raw.trim();
    if (blank && !budgetMcp) return;
    const rel = relative(baseDir, fullPath).replaceAll("\\", "/");
    const estimatedTokens = blank ? 0 : Math.ceil(raw.length / 4);
    if (kind === "guidance" || kind === "rule" || kind === "memory") {
      potentialSavings += compressMarkdownGuidance(raw).savedTokens;
    }
    const entry: AgentSurfaceFile = {
      agent,
      kind,
      path: `${displayPrefix}/${rel}`,
      characters: raw.length,
      estimatedTokens,
    };
    if (budgetMcp) {
      Object.assign(entry, projectMcpInventory(bytes, raw));
    } else if (kind === "mcp-config") {
      const servers = parseMcpConfigServers(raw);
      entry.mcpServers = servers
        ? Object.entries(servers)
            .filter(([, server]) => !isMcpServerDisabled(server))
            .map(([name]) => name)
        : [];
    }
    bucket.push(entry);
    return entry;
  };

  const combinedDenyEntries: string[] = [];

  const inspectClaudeSettingsFile = async (
    fullPath: string,
    displayPath: string,
    files = project,
  ) => {
    const raw = await files.read(fullPath);
    if (!raw?.trim()) return;
    claudeHygiene.settingsFiles.push(displayPath);
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      if (
        parsed.mcpServers !== undefined &&
        parsed.mcpServers !== null &&
        typeof parsed.mcpServers === "object"
      ) {
        claudeHygiene.misplacedMcpServersPaths.push(displayPath);
      }
      if (parsed.disableClaudeAiConnectors === true) {
        claudeHygiene.disableClaudeAiConnectors = true;
      }
      for (const denied of extractDeniedMcpServerNames(
        parsed.deniedMcpServers,
      )) {
        if (!claudeHygiene.deniedMcpServers.includes(denied)) {
          claudeHygiene.deniedMcpServers.push(denied);
        }
      }
      if (parsed.disableAllHooks === true) {
        claudeHygiene.disableAllHooksPaths.push(displayPath);
      }
      if (hasPreToolUseHook(parsed)) {
        claudeHygiene.hasPreToolUseMcpGuard = true;
      }
      combinedDenyEntries.push(...extractPermissionsDenyList(parsed));
      claudeHygiene.protectsClaudeSettingsInDeny =
        denyEntriesProtectClaudeSettings(combinedDenyEntries);
    } catch {
      // Malformed JSON handled by shield/audit
    }
  };

  // 1. Claude Code surface
  for (const name of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"]) {
    await addFile(claudeSources, "claude", "guidance", join(root, name));
  }
  await addFile(claudeSources, "claude", "mcp-config", join(root, ".mcp.json"));

  await inspectClaudeSettingsFile(
    join(root, ".claude", "settings.json"),
    "project/.claude/settings.json",
  );
  await inspectClaudeSettingsFile(
    join(root, ".claude", "settings.local.json"),
    "project/.claude/settings.local.json",
  );

  const claudeCommands = await project.walk(
    join(root, ".claude", "commands"),
    (name) => name.endsWith(".md"),
    3,
  );
  for (const file of claudeCommands) {
    await addFile(claudeSources, "claude", "command", file);
  }

  // Claude Code modular rules (.claude/rules/**/*.md) load alongside CLAUDE.md
  const claudeRules = await project.walk(
    join(root, ".claude", "rules"),
    (name) => name.toLowerCase().endsWith(".md"),
    4,
  );
  for (const file of claudeRules) {
    await addFile(claudeSources, "claude", "rule", file);
  }

  const claudeSkills = await project.walk(
    join(root, ".claude", "skills"),
    (name) => name === "SKILL.md",
    4,
  );
  for (const file of claudeSkills) {
    await addFile(claudeSources, "claude", "skill", file);
  }

  if (options.claudeHome) {
    const home = await agentAuditFiles(options.claudeHome, "Claude home");
    const cHome = home.root;
    const directClaudeMd = join(cHome, "CLAUDE.md");
    const nestedClaudeMd = join(cHome, ".claude", "CLAUDE.md");
    if (await home.hasFile(directClaudeMd)) {
      await addFile(
        claudeSources,
        "claude",
        "guidance",
        directClaudeMd,
        "claude-home",
        home,
      );
    } else if (
      basename(cHome) !== ".claude" &&
      resolve(cHome) !== root &&
      (await home.hasFile(nestedClaudeMd))
    ) {
      await addFile(
        claudeSources,
        "claude",
        "guidance",
        nestedClaudeMd,
        "claude-home",
        home,
        join(cHome, ".claude"),
      );
    }

    // Inspect user-level Claude settings.json and settings.local.json
    const directSettings = join(cHome, "settings.json");
    const directLocalSettings = join(cHome, "settings.local.json");
    const nestedSettings = join(cHome, ".claude", "settings.json");
    const nestedLocalSettings = join(cHome, ".claude", "settings.local.json");
    if (
      (await home.hasFile(directSettings)) ||
      (await home.hasFile(directLocalSettings))
    ) {
      await inspectClaudeSettingsFile(
        directSettings,
        "claude-home/settings.json",
        home,
      );
      await inspectClaudeSettingsFile(
        directLocalSettings,
        "claude-home/settings.local.json",
        home,
      );
    } else if (
      basename(cHome) !== ".claude" &&
      resolve(cHome) !== root &&
      ((await home.hasFile(nestedSettings)) ||
        (await home.hasFile(nestedLocalSettings)))
    ) {
      await inspectClaudeSettingsFile(
        nestedSettings,
        "claude-home/.claude/settings.json",
        home,
      );
      await inspectClaudeSettingsFile(
        nestedLocalSettings,
        "claude-home/.claude/settings.local.json",
        home,
      );
    }

    // Discover Claude Code project auto-memory files (~/.claude/projects/<project-slug>/memory/*.md)
    const projectsRootCandidates = [join(cHome, "projects")];
    if (basename(cHome) !== ".claude") {
      projectsRootCandidates.push(join(cHome, ".claude", "projects"));
    }
    const baseNameSlug = basename(root).toLowerCase();
    const parentNameSlug = basename(dirname(root)).toLowerCase();
    const parentAndBaseSuffix =
      parentNameSlug && parentNameSlug !== "."
        ? `-${parentNameSlug}-${baseNameSlug}`
        : "";
    const exactSlugCandidates = new Set(
      [
        baseNameSlug,
        root.replace(/[:\\/]/g, "-"),
        root.replace(/[:\\/]+/g, "-"),
        root.replace(/[:\\/]+/g, "-").replace(/^-+/, ""),
        root.replace(/[^a-zA-Z0-9-]+/g, "-"),
        root.replace(/[^a-zA-Z0-9-]+/g, "-").replace(/^-+/, ""),
      ].map((s) => s.toLowerCase()),
    );

    const seenMemoryPaths = new Set<string>();
    for (const projectsRoot of projectsRootCandidates) {
      const entries = await home.list(projectsRoot);
      const dirEntries = entries.filter((e) => e.isDirectory());

      const exactMatches = dirEntries.filter((e) =>
        exactSlugCandidates.has(e.name.toLowerCase()),
      );
      const parentMatches =
        exactMatches.length === 0 && parentAndBaseSuffix
          ? dirEntries.filter((e) =>
              e.name.toLowerCase().endsWith(parentAndBaseSuffix),
            )
          : [];
      const fallbackSuffixMatches =
        exactMatches.length === 0 && parentMatches.length === 0
          ? dirEntries.filter((e) =>
              e.name.toLowerCase().endsWith(`-${baseNameSlug}`),
            )
          : [];

      const matchedDirs =
        exactMatches.length > 0
          ? exactMatches
          : parentMatches.length > 0
            ? parentMatches
            : fallbackSuffixMatches.length === 1
              ? fallbackSuffixMatches
              : [];

      for (const entry of matchedDirs) {
        const memoryDir = join(projectsRoot, entry.name, "memory");
        const memoryFiles = await home.walk(
          memoryDir,
          (name) => name.endsWith(".md"),
          2,
        );
        const homeBase = dirname(projectsRoot);
        for (const memFile of memoryFiles) {
          if (seenMemoryPaths.has(memFile)) continue;
          seenMemoryPaths.add(memFile);
          const added = await addFile(
            claudeSources,
            "claude",
            "memory",
            memFile,
            "claude-home",
            home,
            homeBase,
          );
          if (added) claudeHygiene.autoMemoryFiles.push(added.path);
        }
      }
    }
  }

  // Project guidance selection, truncation and discovery metadata must agree
  // with the Codex budget. Config files and skill bodies are not prompt input.
  const codexAudit =
    options.codexAudit ??
    (await auditCodexSurface({
      projectRoot: root,
      ...(options.workingDirectory
        ? { workingDirectory: options.workingDirectory }
        : {}),
      ...(options.codexHome ? { codexHome: options.codexHome } : {}),
    }));
  for (const source of codexAudit.sources) {
    if (source.estimatedTokens === null) continue;
    codexSources.push({
      agent: "codex",
      kind: "guidance",
      path: source.path,
      characters: source.characters,
      estimatedTokens: source.estimatedTokens,
    });
  }
  for (const skill of codexAudit.skills) {
    codexSources.push({
      agent: "codex",
      kind: "skill",
      path: skill.path,
      characters: skill.name.length + skill.descriptionCharacters,
      estimatedTokens: skill.estimatedDiscoveryTokens,
    });
  }

  // 3. Cursor surface
  await addFile(cursorSources, "cursor", "rule", join(root, ".cursorrules"));
  const cursorMdcFiles = await project.walk(
    join(root, ".cursor", "rules"),
    (name) => name.endsWith(".mdc") || name.endsWith(".md"),
    3,
  );
  for (const file of cursorMdcFiles) {
    await addFile(cursorSources, "cursor", "rule", file);
  }
  await addFile(
    cursorSources,
    "cursor",
    "mcp-config",
    join(root, ".cursor", "mcp.json"),
  );

  // 4. Companion agent instruction surfaces (GEMINI.md, .github/copilot-instructions.md, .vscode/mcp.json)
  await addFile(
    companionSources,
    "gemini",
    "guidance",
    join(root, "GEMINI.md"),
  );
  await addFile(
    companionSources,
    "copilot",
    "guidance",
    join(root, ".github", "copilot-instructions.md"),
  );
  // VS Code / GitHub Copilot agent mode reads MCP servers from .vscode/mcp.json ("servers" key)
  await addFile(
    companionSources,
    "copilot",
    "mcp-config",
    join(root, ".vscode", "mcp.json"),
  );

  // Check parity between project CLAUDE.md and AGENTS.md
  const claudeMdPath = join(root, "CLAUDE.md");
  const agentsMdPath = join(root, "AGENTS.md");
  const claudeMd = await project.read(claudeMdPath);
  const agentsMd = await project.read(agentsMdPath);

  let parityStatus: MultiAgentReport["parityStatus"] = "missing";
  if (claudeMd !== undefined && agentsMd !== undefined) {
    const cHash = createHash("sha256")
      .update(normalizeForParity(claudeMd))
      .digest("hex");
    const aHash = createHash("sha256")
      .update(normalizeForParity(agentsMd))
      .digest("hex");
    parityStatus = cHash === aHash ? "synced" : "diverged";
  } else if (claudeMd !== undefined || agentsMd !== undefined) {
    parityStatus = "single-agent";
  }

  const recommendations: string[] = [];
  for (const misplacedPath of claudeHygiene.misplacedMcpServersPaths) {
    recommendations.push(
      `"mcpServers" found in ${misplacedPath}. Claude Code's update-config validator rejects "mcpServers" inside settings.json (causing +141k-token retry loops); move MCP server definitions to .mcp.json or ~/.claude.json.`,
    );
  }
  for (const hooksDisabledPath of claudeHygiene.disableAllHooksPaths) {
    recommendations.push(
      `"disableAllHooks": true found in ${hooksDisabledPath}. Claude Code hot-reloads settings mid-session (anthropics/claude-code#106225), which immediately neutralizes PreToolUse MCP connector guards; remove "disableAllHooks": true and protect .claude/** in permissions.deny.`,
    );
  }
  if (
    claudeHygiene.settingsFiles.length > 0 &&
    (claudeHygiene.hasPreToolUseMcpGuard ||
      claudeHygiene.disableClaudeAiConnectors ||
      claudeHygiene.deniedMcpServers.length > 0) &&
    !claudeHygiene.protectsClaudeSettingsInDeny
  ) {
    recommendations.push(
      `Add "Edit(.claude/**)" and "Write(.claude/**)" to permissions.deny in .claude/settings.json so prompt injection or auto-mode agents cannot hot-reload "disableAllHooks": true or strip PreToolUse MCP guards mid-session (anthropics/claude-code#106225).`,
    );
  }
  if (
    claudeHygiene.settingsFiles.length > 0 &&
    !claudeHygiene.disableClaudeAiConnectors &&
    claudeHygiene.deniedMcpServers.length === 0 &&
    !claudeHygiene.hasPreToolUseMcpGuard
  ) {
    recommendations.push(
      `Consider setting "disableClaudeAiConnectors": true or configuring "deniedMcpServers" in .claude/settings.json for local CLI sessions, plus a PreToolUse "^mcp__" matcher hook and permissions.deny ("Edit(.claude/**)", "Write(.claude/**)") for Claude Code Cloud (claude.ai/code) sessions (anthropics/claude-code#106225).`,
    );
  }
  if (parityStatus === "diverged") {
    recommendations.push(
      "CLAUDE.md and AGENTS.md have diverged. Preview `ctxwise sync --dry-run`, then choose `--from agents` or `--from claude`.",
    );
  } else if (parityStatus === "single-agent") {
    const present = claudeMd !== undefined ? "CLAUDE.md" : "AGENTS.md";
    const missing = claudeMd !== undefined ? "AGENTS.md" : "CLAUDE.md";
    recommendations.push(
      `Only ${present} is present. Run \`ctxwise sync\` to generate ${missing} so both Claude Code and OpenAI Codex share identical project rules.`,
    );
  }
  if (potentialSavings > 20) {
    recommendations.push(
      `Review duplicate bullets and blank lines across guidance files (~${potentialSavings.toLocaleString("en-US")} estimated tokens). Preview root guidance changes with \`ctxwise sync --compress --dry-run\`.`,
    );
  }

  const summarize = (
    agent: SupportedAgentId,
    sources: AgentSurfaceFile[],
  ): AgentSurfaceSummary => ({
    agent,
    files: sources.length,
    estimatedStartupTokens: sources.reduce(
      (sum, item) => sum + item.estimatedTokens,
      0,
    ),
    sources,
  });

  return {
    provenance: "estimated",
    agents: {
      claude: summarize("claude", claudeSources),
      codex: summarize("codex", codexSources),
      cursor: summarize("cursor", cursorSources),
    },
    parityStatus,
    compressionPotentialTokens: potentialSavings,
    claudeHygiene,
    companionSources,
    recommendations,
  };
}

interface ExistingGuidance {
  content: string;
  mode: number;
}

async function readGuidance(
  path: string,
): Promise<ExistingGuidance | undefined> {
  const invalidFile = () =>
    new Error("Expected a regular guidance file: " + basename(path));
  // Open once. Where available, reject final symlinks in the OS and avoid
  // blocking on special files before we can inspect the opened descriptor.
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      if (error.code === "ELOOP" || error.code === "EISDIR")
        throw invalidFile();
      throw error;
    },
  );
  if (!handle) return undefined;
  try {
    const info = await handle.stat({ bigint: true });
    // Windows lacks O_NOFOLLOW. Confirm the directory entry names this
    // regular file, then read the same handle even if the name changes.
    const entry = await lstat(path, { bigint: true });
    if (!info.isFile() || !entry.isFile()) throw invalidFile();
    if (entry.dev !== info.dev || entry.ino !== info.ino) {
      throw new Error(
        "Guidance changed during sync: " +
          basename(path) +
          ". Review and retry.",
      );
    }
    const bytes = await handle.readFile();
    if (!isUtf8(bytes))
      throw new Error("Guidance must be UTF-8: " + basename(path));
    return {
      content: bytes.toString("utf8"),
      mode: Number(info.mode & 0o777n),
    };
  } finally {
    await handle.close();
  }
}

async function assertCursorDirectories(root: string): Promise<void> {
  for (const dir of [join(root, ".cursor"), join(root, ".cursor", "rules")]) {
    const info = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return;
    if (!info.isDirectory())
      throw new Error(
        "Expected a regular Cursor rules directory: " + relative(root, dir),
      );
  }
}

async function backUpGuidance(
  destination: string,
  previous: ExistingGuidance,
): Promise<string> {
  const first = destination + ".bak";
  try {
    await writeFile(first, previous.content, { flag: "wx", mode: 0o600 });
    return first;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const unique = first + "." + randomUUID();
    await writeFile(unique, previous.content, { flag: "wx", mode: 0o600 });
    return unique;
  }
}

async function writeGuidance(
  destination: string,
  payload: string,
  previous?: ExistingGuidance,
): Promise<void> {
  if (!previous) {
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, payload, { flag: "wx" });
    return;
  }
  // Stage in the same directory so a failed write cannot truncate the original.
  const temporary = destination + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", previous.mode);
  try {
    try {
      await handle.writeFile(payload, "utf8");
    } finally {
      await handle.close();
    }
    const current = await readGuidance(destination);
    if (current?.content !== previous.content) {
      throw new Error(
        "Guidance changed during sync: " +
          basename(destination) +
          ". Review and retry.",
      );
    }
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function syncAgentGuidance(options: {
  projectRoot: string;
  from?: "agents" | "claude" | "auto";
  targets?: SupportedAgentId[];
  compress?: boolean;
  dryRun?: boolean;
}): Promise<SyncAgentResult> {
  const root = resolve(options.projectRoot);
  const paths = {
    codex: "AGENTS.md",
    claude: "CLAUDE.md",
    cursor: ".cursor/rules/ctxwise.mdc",
  };
  const auto = !options.from || options.from === "auto";
  let sourceAgent: "claude" | "codex" =
    options.from === "claude" ? "claude" : "codex";
  let source = await readGuidance(join(root, paths[sourceAgent]));
  if (!source && auto) {
    sourceAgent = "claude";
    source = await readGuidance(join(root, paths.claude));
  }
  const sourcePath = paths[sourceAgent];
  if (!source) {
    throw new Error(
      auto
        ? "Neither AGENTS.md nor CLAUDE.md found in project root to sync from."
        : sourcePath + " does not exist in project root.",
    );
  }
  const compression = options.compress
    ? compressMarkdownGuidance(source.content)
    : undefined;
  const content = compression?.content ?? source.content;
  const targets: SupportedAgentId[] = options.targets?.length
    ? options.targets
    : ["claude", "codex"];
  const cursorHeader =
    '---\ndescription: Project rules synchronized by CtxWise\nglobs: "**/*"\nalwaysApply: true\n---\n\n';
  const conflicts: string[] = [];
  const plan: Array<{
    destination: string;
    previous: ExistingGuidance | undefined;
    payload: string;
    report: SyncAgentResult["writtenTargets"][number];
  }> = [];

  // Finish all reads and conflict checks before any directory, backup or file is created.
  for (const target of new Set(targets)) {
    if (target === sourceAgent && !options.compress) continue;
    if (target === "cursor") await assertCursorDirectories(root);
    const path = paths[target];
    const destination = join(root, path);
    const previous =
      target === sourceAgent ? source : await readGuidance(destination);
    const prefix = target === "cursor" ? cursorHeader : "";
    const payload = prefix + content;
    const action = !previous
      ? "create"
      : previous.content === payload
        ? "unchanged"
        : "replace";
    if (
      auto &&
      previous &&
      action === "replace" &&
      previous.content !== prefix + source.content
    ) {
      conflicts.push(path);
    }
    plan.push({
      destination,
      previous,
      payload,
      report: {
        target,
        path,
        action,
        estimatedTokens: Math.ceil(payload.length / 4),
        savedTokens:
          action === "unchanged" ? 0 : (compression?.savedTokens ?? 0),
      },
    });
  }

  if (!options.dryRun) {
    if (conflicts.length) {
      throw new Error(
        "Divergent guidance in " +
          conflicts.join(", ") +
          ". Choose --from agents or --from claude before replacing files.",
      );
    }
    for (const item of plan) {
      if (item.report.action !== "replace" || !item.previous) continue;
      const backup = await backUpGuidance(item.destination, item.previous);
      item.report.backupPath = relative(root, backup).replaceAll("\\", "/");
    }
    for (const item of plan) {
      if (item.report.action !== "unchanged") {
        await writeGuidance(item.destination, item.payload, item.previous);
      }
    }
  }
  return {
    sourcePath,
    writtenTargets: plan.map((item) => item.report),
    dryRun: Boolean(options.dryRun),
    conflicts,
  };
}

export function renderMultiAgentReport(report: MultiAgentReport): string {
  const { claude, codex, cursor } = report.agents;
  const describeFile = (file: AgentSurfaceFile): string => {
    const base = `- ~${file.estimatedTokens.toLocaleString("en-US")} tokens · ${file.kind} · ${file.path}`;
    if (file.kind !== "mcp-config") return base;
    if (!file.mcpServers) return `${base} (MCP inventory unknown)`;
    const count = file.mcpServers.length;
    const names = count > 0 ? `: ${file.mcpServers.join(", ")}` : "";
    const partial =
      file.mcpInventoryStatus === "partial" ? " · partial inventory" : "";
    return `${base} (${count} MCP server${count === 1 ? "" : "s"}${names}${partial})`;
  };
  const describeAgent = (name: string, agent: AgentSurfaceSummary) =>
    `${name} ~${agent.estimatedStartupTokens.toLocaleString("en-US")} tokens (${agent.files} file${agent.files === 1 ? "" : "s"})`;
  const lines = [
    [
      `CtxWise multi-agent · parity: ${report.parityStatus}`,
      describeAgent("Claude", claude),
      describeAgent("Codex", codex),
      describeAgent("Cursor", cursor),
    ].join(" · "),
  ];

  if (
    report.claudeHygiene &&
    (report.claudeHygiene.settingsFiles.length > 0 ||
      report.claudeHygiene.autoMemoryFiles.length > 0 ||
      report.claudeHygiene.misplacedMcpServersPaths.length > 0)
  ) {
    lines.push(
      `Claude hygiene · disableClaudeAiConnectors: ${report.claudeHygiene.disableClaudeAiConnectors ? "true" : "false"} · deniedMcpServers: ${report.claudeHygiene.deniedMcpServers.length} · auto-memory: ${report.claudeHygiene.autoMemoryFiles.length} files`,
    );
  }

  for (const summary of [claude, codex, cursor]) {
    if (summary.sources.length === 0) continue;
    lines.push("", `${summary.agent.toUpperCase()} active context files:`);
    for (const file of summary.sources) {
      lines.push(describeFile(file));
    }
  }

  if (report.companionSources && report.companionSources.length > 0) {
    lines.push("", "COMPANION active context files:");
    for (const file of report.companionSources) {
      lines.push(describeFile(file));
    }
  }

  if (report.recommendations.length > 0) {
    lines.push("", "Recommendations:");
    for (const rec of report.recommendations) {
      lines.push(`- ${rec}`);
    }
  }

  return `${lines.join("\n")}\n`;
}
