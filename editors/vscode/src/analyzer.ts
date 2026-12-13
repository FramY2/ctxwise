import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CODEX_BYTE_CAP = 32_768;
export const DEFAULT_TOKENS_PER_MCP_SERVER = 1_200;

export const WATCHED_RELATIVE_FILES = [
  "CLAUDE.md",
  "AGENTS.md",
  "AGENTS.override.md",
  ".cursorrules",
  ".mcp.json",
  ".cursor/mcp.json",
  ".vscode/mcp.json",
  ".codex/config.toml",
  ".claude/settings.json",
  ".claude/settings.local.json",
] as const;

/** Directory of Claude Code modular rules scanned recursively for `*.md`. */
export const CLAUDE_RULES_RELATIVE_DIR = ".claude/rules";

/** JSON MCP config files (`mcpServers` for Claude/Cursor, `servers` for VS Code). */
export const MCP_JSON_RELATIVE_FILES: readonly string[] = [
  ".mcp.json",
  ".cursor/mcp.json",
  ".vscode/mcp.json",
];

/** Glob used by the extension's FileSystemWatcher to refresh the status bar. */
export const WATCHER_GLOB = `**/{${[
  ...WATCHED_RELATIVE_FILES,
  `${CLAUDE_RULES_RELATIVE_DIR}/**/*.md`,
].join(",")}}`;

const MAX_RULES_DEPTH = 6;

export function listClaudeRuleFiles(workspaceRoot: string): string[] {
  const results: string[] = [];
  const walk = (relDir: string, depth: number): void => {
    if (depth > MAX_RULES_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(workspaceRoot, relDir), {
        withFileTypes: true,
      });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        results.push(rel);
      }
    }
  };
  walk(CLAUDE_RULES_RELATIVE_DIR, 0);
  return results.sort();
}

export type ContextGrade = "A" | "B" | "C" | "D" | "F";

export interface FileBreakdownEntry {
  relativePath: string;
  bytes: number;
  estimatedTokens: number;
  secretCount: number;
}

export interface WorkspaceContextSummary {
  workspaceRoot: string;
  files: FileBreakdownEntry[];
  instructionTokens: number;
  mcpServerCount: number;
  mcpServerNames: string[];
  estimatedMcpTokens: number;
  totalEstimatedTokens: number;
  codexGuidanceFile: "AGENTS.override.md" | "AGENTS.md" | null;
  codexInstructionBytes: number;
  codexByteCapPercent: number;
  secretCount: number;
  misplacedMcpInSettings: boolean;
  disableAllHooksInSettings: boolean;
  unprotectedHookGuardInSettings: boolean;
  grade: ContextGrade;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?!ant-)(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{24,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^/\s:@]+:[^/\s@]+@[^\s"']+/gi,
];

function isPlaceholderMatch(matchText: string, lineText: string): boolean {
  const lowerMatch = matchText.toLowerCase();
  const lowerLine = lineText.toLowerCase();
  if (
    lowerMatch.includes("example") ||
    lowerMatch.includes("placeholder") ||
    lowerMatch.includes("redacted") ||
    lowerMatch.includes("your_") ||
    lowerMatch.includes("xxxx") ||
    lowerMatch.includes("000000") ||
    /^\$\{[a-z0-9_]+\}$/i.test(matchText)
  ) {
    return true;
  }
  if (
    lowerLine.includes("<your") ||
    lowerLine.includes("your_api_key") ||
    lowerLine.includes("replace_me") ||
    lowerLine.includes("example_key")
  ) {
    return true;
  }
  if (matchText.includes("://")) {
    const credMatch = /:\/\/([^/\s:@]+):([^/\s@]+)@/.exec(matchText);
    if (credMatch) {
      const pass = (credMatch[2] ?? "").toLowerCase();
      if (
        pass === "pass" ||
        pass === "password" ||
        pass === "secret" ||
        pass === "changeme" ||
        pass === "postgres" ||
        pass === "root" ||
        pass.startsWith("$") ||
        pass.startsWith("<")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function countSecretsInContent(content: string): number {
  let count = 0;
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    for (const pattern of SECRET_PATTERNS) {
      const regex = new RegExp(pattern.source, pattern.flags);
      let match: RegExpExecArray | null = regex.exec(line);
      while (match !== null) {
        if (!isPlaceholderMatch(match[0], line)) {
          count += 1;
        }
        match = regex.exec(line);
      }
    }
  }
  return count;
}

function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = input.indexOf("*/", i + 2);
      i = end === -1 ? input.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export function parseMcpServersFromJson(content: string): string[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    try {
      // .vscode/mcp.json is JSONC (comments + trailing commas allowed)
      parsed = JSON.parse(stripJsonComments(content)) as Record<
        string,
        unknown
      >;
    } catch {
      // Ignore malformed JSON while user is editing
      return [];
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  // Claude Code / Cursor use "mcpServers"; VS Code .vscode/mcp.json uses "servers"
  const servers = parsed["mcpServers"] ?? parsed["servers"];
  if (servers && typeof servers === "object" && !Array.isArray(servers)) {
    return Object.keys(servers as Record<string, unknown>).filter((name) => {
      const entry = (servers as Record<string, unknown>)[name];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        return rec["disabled"] !== true && rec["enabled"] !== false;
      }
      return true;
    });
  }
  return [];
}

export function parseMcpServersFromToml(content: string): string[] {
  const names = new Set<string>();
  const lines = content.split(/\r?\n/);
  const headerRegex =
    /^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/;
  const anySectionRegex = /^\s*\[.*\]\s*(?:#.*)?$/;

  let currentServer: string | undefined;
  let currentDisabled = false;

  const commitCurrent = (): void => {
    if (currentServer) {
      if (!currentDisabled) {
        names.add(currentServer);
      } else {
        names.delete(currentServer);
      }
    }
  };

  for (const line of lines) {
    const headerMatch = headerRegex.exec(line);
    if (headerMatch) {
      commitCurrent();
      currentServer = headerMatch[1] ?? headerMatch[2] ?? headerMatch[3];
      currentDisabled = false;
      continue;
    }
    if (anySectionRegex.test(line)) {
      commitCurrent();
      currentServer = undefined;
      currentDisabled = false;
      continue;
    }
    if (currentServer) {
      const stripped = line.replace(/#.*$/, "").trim();
      if (
        /^enabled\s*=\s*false$/i.test(stripped) ||
        /^disabled\s*=\s*true$/i.test(stripped)
      ) {
        currentDisabled = true;
      }
    }
  }
  commitCurrent();

  return [...names];
}

function extractPermissionsDenyList(parsed: Record<string, unknown>): string[] {
  const perms = parsed["permissions"];
  if (!perms || typeof perms !== "object" || Array.isArray(perms)) return [];
  const deny = (perms as Record<string, unknown>)["deny"];
  if (!Array.isArray(deny)) return [];
  return deny.filter((item): item is string => typeof item === "string");
}

function denyEntriesProtectClaudeSettings(
  denyEntries: readonly string[],
): boolean {
  const checkTool = (tool: "Edit" | "Write"): boolean => {
    let coversSettingsJson = false;
    let coversSettingsLocalJson = false;
    const bareRe = new RegExp(`^${tool}$`, "i");
    const callRe = new RegExp(`^${tool}\\(\\s*(.*?)\\s*\\)$`, "i");

    for (const raw of denyEntries) {
      const trimmed = raw.trim();
      if (bareRe.test(trimmed)) {
        return true;
      }
      const match = callRe.exec(trimmed);
      if (!match?.[1]) continue;
      const pattern = match[1]
        .trim()
        .replace(/^["']|["']$/g, "")
        .replaceAll("\\", "/");
      if (
        pattern === "*" ||
        pattern === "**" ||
        pattern === "**/*" ||
        pattern === "." ||
        pattern === "./*" ||
        pattern === "./**" ||
        pattern === "/*" ||
        pattern === "/**"
      ) {
        return true;
      }
      const rel = pattern.replace(/^(?:\.\/|\/)?(?:\*\*\/)?/, "").toLowerCase();
      if (
        rel === ".claude" ||
        rel === ".claude/" ||
        rel === ".claude/*" ||
        rel === ".claude/**" ||
        rel === ".claude/**/*" ||
        rel === ".claude/*.json" ||
        rel === ".claude/**/*.json" ||
        /^\.claude\/settings(?:\*|\.\*)/.test(rel)
      ) {
        return true;
      }
      if (rel === ".claude/settings.json") {
        coversSettingsJson = true;
      }
      if (
        rel === ".claude/settings.local.json" ||
        rel === ".claude/*.local.json" ||
        rel === ".claude/settings.local*"
      ) {
        coversSettingsLocalJson = true;
      }
    }

    return coversSettingsJson && coversSettingsLocalJson;
  };

  return checkTool("Edit") && checkTool("Write");
}

function hasSettingsHookOrConnectorGuard(
  parsed: Record<string, unknown>,
): boolean {
  const hooks = parsed["hooks"];
  if (hooks && typeof hooks === "object" && !Array.isArray(hooks)) {
    const preToolUse = (hooks as Record<string, unknown>)["PreToolUse"];
    if (Array.isArray(preToolUse) && preToolUse.length > 0) return true;
  }
  if (parsed["disableClaudeAiConnectors"] === true) return true;
  const denied = parsed["deniedMcpServers"];
  if (Array.isArray(denied) && denied.length > 0) return true;
  if (denied && typeof denied === "object" && Object.keys(denied).length > 0) {
    return true;
  }
  return false;
}

export function computeContextGrade(input: {
  totalEstimatedTokens: number;
  codexByteCapPercent: number;
  secretCount: number;
  misplacedMcpInSettings: boolean;
  disableAllHooksInSettings?: boolean;
  unprotectedHookGuardInSettings?: boolean;
}): ContextGrade {
  if (
    input.secretCount > 0 ||
    input.codexByteCapPercent > 100 ||
    input.disableAllHooksInSettings
  ) {
    return "F";
  }
  if (
    input.misplacedMcpInSettings ||
    input.unprotectedHookGuardInSettings ||
    input.totalEstimatedTokens > 15_000 ||
    input.codexByteCapPercent > 85
  ) {
    return "D";
  }
  if (input.totalEstimatedTokens > 8_000 || input.codexByteCapPercent > 65) {
    return "C";
  }
  if (input.totalEstimatedTokens > 3_500 || input.codexByteCapPercent > 40) {
    return "B";
  }
  return "A";
}

export function formatCompactTokens(tokens: number): string {
  if (tokens < 1_000) {
    return `${tokens}`;
  }
  const k = tokens / 1_000;
  return `${k.toFixed(1).replace(/\.0$/, "")}k`;
}

export function analyzeWorkspaceContext(
  workspaceRoot: string,
): WorkspaceContextSummary {
  const files: FileBreakdownEntry[] = [];
  let instructionTokens = 0;
  let codexGuidanceFile: WorkspaceContextSummary["codexGuidanceFile"] = null;
  let codexInstructionBytes = 0;
  let secretCount = 0;
  let misplacedMcpInSettings = false;
  let disableAllHooksInSettings = false;
  let hasHookOrConnectorGuard = false;
  const combinedDenyEntries: string[] = [];
  const mcpServerNamesSet = new Set<string>();

  const relativePaths: string[] = [
    ...WATCHED_RELATIVE_FILES,
    ...listClaudeRuleFiles(workspaceRoot),
  ];

  for (const relPath of relativePaths) {
    const absPath = join(workspaceRoot, relPath);
    if (!existsSync(absPath)) {
      continue;
    }
    let content = "";
    try {
      content = readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    const bytes = Buffer.byteLength(content, "utf8");
    const fileSecrets = countSecretsInContent(content);
    secretCount += fileSecrets;

    if (MCP_JSON_RELATIVE_FILES.includes(relPath)) {
      for (const name of parseMcpServersFromJson(content)) {
        mcpServerNamesSet.add(name);
      }
      files.push({
        relativePath: relPath,
        bytes,
        estimatedTokens: Math.ceil(bytes / 4),
        secretCount: fileSecrets,
      });
      continue;
    }

    if (relPath === ".codex/config.toml") {
      for (const name of parseMcpServersFromToml(content)) {
        mcpServerNamesSet.add(name);
      }
      files.push({
        relativePath: relPath,
        bytes,
        estimatedTokens: Math.ceil(bytes / 4),
        secretCount: fileSecrets,
      });
      continue;
    }

    if (
      relPath === ".claude/settings.json" ||
      relPath === ".claude/settings.local.json"
    ) {
      try {
        const parsed = JSON.parse(content) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if (
            "mcpServers" in rec &&
            rec["mcpServers"] !== null &&
            typeof rec["mcpServers"] === "object"
          ) {
            misplacedMcpInSettings = true;
          }
          if (rec["disableAllHooks"] === true) {
            disableAllHooksInSettings = true;
          }
          if (hasSettingsHookOrConnectorGuard(rec)) {
            hasHookOrConnectorGuard = true;
          }
          combinedDenyEntries.push(...extractPermissionsDenyList(rec));
        }
      } catch {
        // Ignore parse error while typing
      }
      files.push({
        relativePath: relPath,
        bytes,
        estimatedTokens: Math.ceil(bytes / 4),
        secretCount: fileSecrets,
      });
      continue;
    }

    const estimatedTokens = Math.ceil(bytes / 4);
    if (relPath === "AGENTS.md" || relPath === "AGENTS.override.md") {
      // Project discovery picks one file per directory. Even an empty
      // override shadows the regular file, which we still scan for secrets.
      if (relPath === "AGENTS.override.md" || !codexGuidanceFile) {
        codexGuidanceFile = relPath;
        codexInstructionBytes = content.trim() ? bytes : 0;
      }
    } else {
      instructionTokens += estimatedTokens;
    }

    files.push({
      relativePath: relPath,
      bytes,
      estimatedTokens,
      secretCount: fileSecrets,
    });
  }

  instructionTokens += Math.ceil(codexInstructionBytes / 4);
  const protectsClaudeSettings =
    denyEntriesProtectClaudeSettings(combinedDenyEntries);
  const unprotectedHookGuardInSettings =
    hasHookOrConnectorGuard && !protectsClaudeSettings;
  const mcpServerNames = [...mcpServerNamesSet].sort();
  const mcpServerCount = mcpServerNames.length;
  const estimatedMcpTokens = mcpServerCount * DEFAULT_TOKENS_PER_MCP_SERVER;
  const totalEstimatedTokens = instructionTokens + estimatedMcpTokens;
  const codexByteCapPercent = Number(
    ((codexInstructionBytes / CODEX_BYTE_CAP) * 100).toFixed(1),
  );

  const grade = computeContextGrade({
    totalEstimatedTokens,
    codexByteCapPercent,
    secretCount,
    misplacedMcpInSettings,
    disableAllHooksInSettings,
    unprotectedHookGuardInSettings,
  });

  return {
    workspaceRoot,
    files,
    instructionTokens,
    mcpServerCount,
    mcpServerNames,
    estimatedMcpTokens,
    totalEstimatedTokens,
    codexGuidanceFile,
    codexInstructionBytes,
    codexByteCapPercent,
    secretCount,
    misplacedMcpInSettings,
    disableAllHooksInSettings,
    unprotectedHookGuardInSettings,
    grade,
  };
}

export function formatStatusBarText(summary: WorkspaceContextSummary): string {
  const icon =
    summary.secretCount > 0 || summary.grade === "F"
      ? "$(warning)"
      : "$(shield)";
  const tokLabel = formatCompactTokens(summary.totalEstimatedTokens);
  const secretLabel =
    summary.secretCount === 1 ? "1 secret" : `${summary.secretCount} secrets`;
  return `${icon} CtxWise: ~${tokLabel} tok · Grade ${summary.grade} · ${secretLabel}`;
}

function safeMarkdownLabel(value: string): string {
  return value.replace(/[`|\r\n]/g, "_");
}

export function formatStatusBarTooltip(
  summary: WorkspaceContextSummary,
): string {
  const lines: string[] = [];
  lines.push(`### 🛡️ CtxWise Context Firewall — Grade **${summary.grade}**`);
  lines.push("");
  lines.push(
    `- **File and catalog estimate** · ~${summary.totalEstimatedTokens.toLocaleString("en-US")} tokens (~${summary.instructionTokens.toLocaleString("en-US")} instructions + ~${summary.estimatedMcpTokens.toLocaleString("en-US")} MCP)`,
    "- Heuristic across agents at the workspace root. Counts one token per four instruction bytes and 1,200 tokens per distinct declared server. Actual loaded tools and cache use are unknown.",
    `- **Codex root guidance** · ${summary.codexGuidanceFile ? "\`" + summary.codexGuidanceFile + "\`" : "_none_"} · ${summary.codexInstructionBytes.toLocaleString("en-US")} / ${CODEX_BYTE_CAP.toLocaleString("en-US")} B (${summary.codexByteCapPercent}% of default 32 KiB)`,
  );
  if (
    summary.codexGuidanceFile === "AGENTS.override.md" &&
    summary.files.some((file) => file.relativePath === "AGENTS.md")
  ) {
    lines.push(
      "- \`AGENTS.md\` is shadowed. It is included in the secret scan only.",
    );
  }
  lines.push(
    `- **Declared MCP Servers (${summary.mcpServerCount}):** ${
      summary.mcpServerNames.length > 0
        ? summary.mcpServerNames
            .map((n) => `\`${safeMarkdownLabel(n)}\``)
            .join(", ")
        : "_none_"
    }`,
  );
  lines.push(
    `- **Security Shield:** ${
      summary.secretCount === 0
        ? "✅ `0` leaked secrets detected"
        : `🚨 **${summary.secretCount} exposed secret(s) detected!**`
    }`,
  );
  if (summary.misplacedMcpInSettings) {
    lines.push(
      `- ⚠️ **Claude Settings Hygiene:** \`"mcpServers"\` found in \`.claude/settings.json\` (move to \`.mcp.json\` · see \`#105885\`)`,
    );
  }
  if (summary.disableAllHooksInSettings) {
    lines.push(
      `- 🚨 **Claude Hook Bypass (\`#106225\`):** \`"disableAllHooks": true\` hot-reloads mid-session and neutralizes \`PreToolUse\` MCP guards`,
    );
  }
  if (summary.unprotectedHookGuardInSettings) {
    lines.push(
      `- ⚠️ **Unprotected Claude Guard (\`#106225\`):** Add \`"Edit(.claude/**)"\` and \`"Write(.claude/**)"\` to \`permissions.deny\` to block mid-session hook tampering`,
    );
  }

  if (summary.files.length > 0) {
    lines.push("");
    lines.push("| Scanned file | Est. tokens | Bytes | Secrets |");
    lines.push("| :--- | ---: | ---: | ---: |");
    for (const file of summary.files) {
      lines.push(
        `| \`${safeMarkdownLabel(file.relativePath)}\` | ~${file.estimatedTokens.toLocaleString("en-US")} | ${file.bytes.toLocaleString("en-US")} B | ${file.secretCount} |`,
      );
    }
  } else {
    lines.push("");
    lines.push(
      "_No `CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `.claude/rules/`, or MCP config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`) found in workspace root._",
    );
  }

  lines.push("");
  lines.push(
    "[$(pulse) Run Full Audit](command:ctxwise.runFullAudit) · [$(shield) Scan Secrets (Shield)](command:ctxwise.scanSecrets) · [$(search) Inspect MCP Declarations](command:ctxwise.inspectMcpTax)",
  );

  return lines.join("\n");
}
