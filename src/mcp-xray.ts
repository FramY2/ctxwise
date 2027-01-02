import { randomUUID } from "node:crypto";
import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { CTXWISE_VERSION } from "./version.js";
import { closeStdioChild } from "./stdio-child.js";
import { localExecutable } from "./local-executable.js";
import {
  isMcpIdentifier,
  publicMcpName,
  readMcpManifest,
  type McpManifestPage,
} from "./mcp-manifest.js";

import {
  resolveSpawnInvocation,
  type SpawnInvocation,
} from "./codex-command.js";

export interface McpServerDeclaration {
  name: string;
  source:
    | "project-mcp-json"
    | "cursor-mcp-json"
    | "vscode-mcp-json"
    | "claude-home"
    | "codex-project"
    | "codex-home";
  transport: "stdio" | "http" | "unknown";
  command?: string;
  args?: string[];
  url?: string;
  /** Extra environment variables merged over `process.env` when probing. */
  env?: Record<string, string>;
  /** Existing Codex env_vars are names, never values. */
  envVars?: string[];
  /** Working directory for the server process (resolved against the project root). */
  cwd?: string;
}

/** Project-level JSON MCP configs, in precedence order. */
export const PROJECT_JSON_MCP_CONFIGS: ReadonlyArray<{
  relativePath: string[];
  source: McpServerDeclaration["source"];
}> = [
  { relativePath: [".mcp.json"], source: "project-mcp-json" },
  { relativePath: [".cursor", "mcp.json"], source: "cursor-mcp-json" },
  { relativePath: [".vscode", "mcp.json"], source: "vscode-mcp-json" },
];

export interface McpToolSchemaMetric {
  server: string;
  name: string;
  descriptionCharacters: number;
  schemaCharacters: number;
  propertyCount: number;
  estimatedTokens: number;
  bloated: boolean;
}

export interface McpObservation {
  server: string;
  status: "unprobed" | "failed" | "timeout" | "measured" | "partial";
  toolCount: number | null;
}

export interface McpEvidence {
  tools: McpToolSchemaMetric[];
  observations: McpObservation[];
}

interface McpReportEvidence {
  provenance: "estimated" | "unknown";
  coverage: "unknown" | "partial" | "complete";
  observations: McpObservation[];
  serversDeclared: Pick<
    McpServerDeclaration,
    "name" | "source" | "transport"
  >[];
}

export interface McpXrayReport extends McpReportEvidence {
  toolsAnalyzed: McpToolSchemaMetric[];
  totalSchemaCharacters: number | null;
  estimatedTotalSchemaTokens: number | null;
  bloatedTools: McpToolSchemaMetric[];
  treeShakePotentialTokens: number | null;
  recommendations: string[];
}

export interface McpPruneFileChange {
  path: string;
  backupPath: string | null;
  disabledServers: string[];
  dryRun: boolean;
}

export interface McpPruneReport extends McpReportEvidence {
  mode: "inspect" | "prune";
  dryRun: boolean;
  candidateServers: string[];
  disabledServers: string[];
  modifiedFiles: McpPruneFileChange[];
  bloatedTools: McpToolSchemaMetric[];
  estimatedSavedTokens: number | null;
  recommendations: string[];
}

export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

export function resolveClaudeJsonCandidates(claudeHome: string): string[] {
  const base = expandHomePath(claudeHome);
  const candidates = [join(base, ".claude.json")];
  if (basename(base) === ".claude") {
    candidates.push(join(dirname(base), ".claude.json"));
  } else {
    candidates.push(join(base, ".claude", ".claude.json"));
  }
  return [...new Set(candidates)];
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse JSON that may contain `//` / `/* *\/` comments and trailing commas
 * (JSONC, as accepted by VS Code and Cursor for `mcp.json`).
 * Inventory checks require complete syntax. Existing discovery and lockfile
 * callers retain their tolerant parsing behavior.
 */
export function parseJsonc(
  text: string,
  options: { requireComplete: boolean },
): unknown;
export function parseJsonc(text: string): unknown;
export function parseJsonc(
  text: string,
  options = { requireComplete: false },
): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // fall through to the tolerant parser
  }
  let withoutComments = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const next = text[i + 1];
    if (inString) {
      withoutComments += char;
      if (char === "\\") {
        withoutComments += next ?? "";
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutComments += char;
    } else if (char === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      withoutComments += "\n";
    } else if (char === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (options.requireComplete) {
        if (i === text.length) throw new SyntaxError("Unclosed JSONC comment");
        // A comment separates tokens. Removing it must never join two fragments.
        withoutComments += " ";
      }
      i++;
    } else {
      withoutComments += char;
    }
  }
  let output = "";
  inString = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const char = withoutComments[i]!;
    if (inString) {
      output += char;
      if (char === "\\") {
        output += withoutComments[i + 1] ?? "";
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') inString = true;
    if (char === ",") {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j]!)) j++;
      if (withoutComments[j] === "}" || withoutComments[j] === "]") {
        if (options.requireComplete) {
          let k = i - 1;
          while (k >= 0 && /\s/.test(withoutComments[k]!)) k--;
          if (withoutComments[k] === "{" || withoutComments[k] === "[")
            throw new SyntaxError(
              "Unexpected comma in an empty JSONC container",
            );
        }
        continue;
      }
    }
    output += char;
  }
  return JSON.parse(output);
}

/**
 * Locate the server map inside a JSON MCP config. Claude Code and Cursor use
 * `"mcpServers"`; VS Code's `.vscode/mcp.json` uses `"servers"`. Files with
 * neither key are treated as a bare server map.
 */
function selectJsonServerContainer(raw: Record<string, unknown>): {
  key: "mcpServers" | "servers" | null;
  container: Record<string, unknown>;
} {
  if (raw.mcpServers && typeof raw.mcpServers === "object") {
    return {
      key: "mcpServers",
      container: raw.mcpServers as Record<string, unknown>,
    };
  }
  if (
    raw.servers &&
    typeof raw.servers === "object" &&
    !Array.isArray(raw.servers)
  ) {
    return {
      key: "servers",
      container: raw.servers as Record<string, unknown>,
    };
  }
  return { key: null, container: raw };
}

function substituteWorkspaceVariables(value: string, root: string): string {
  return value.replace(/\$\{(?:workspaceFolder|workspaceRoot)\}/g, root);
}

function readStringRecord(
  value: unknown,
  root: string,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(
      (entry): entry is [string, string | number | boolean] =>
        typeof entry[1] === "string" ||
        typeof entry[1] === "number" ||
        typeof entry[1] === "boolean",
    )
    .map(
      ([key, item]) =>
        [key, substituteWorkspaceVariables(String(item), root)] as const,
    );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function resolveServerCwd(value: unknown, root: string): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const substituted = substituteWorkspaceVariables(value.trim(), root);
  if (substituted === "~" || /^~[\\/]/.test(substituted)) {
    return expandHomePath(substituted);
  }
  return isAbsolute(substituted)
    ? resolve(substituted)
    : resolve(root, substituted);
}

function buildDeclaration(
  name: string,
  record: Record<string, unknown>,
  source: McpServerDeclaration["source"],
  root: string,
): McpServerDeclaration {
  const command =
    typeof record.command === "string" ? record.command : undefined;
  const url = typeof record.url === "string" ? record.url : undefined;
  const args = Array.isArray(record.args)
    ? record.args
        .filter((item): item is string => typeof item === "string")
        .map((item) => substituteWorkspaceVariables(item, root))
    : undefined;
  const env = readStringRecord(record.env, root);
  const envVars = Array.isArray(record.env_vars)
    ? record.env_vars.filter((key): key is string => typeof key === "string")
    : [];
  const cwd = resolveServerCwd(record.cwd, root);
  return {
    name,
    source,
    transport: command ? "stdio" : url ? "http" : "unknown",
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(url ? { url } : {}),
    ...(env ? { env } : {}),
    ...(envVars.length ? { envVars } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function extractJsonMcpServers(
  raw: Record<string, unknown>,
  source: McpServerDeclaration["source"],
  root: string = process.cwd(),
): McpServerDeclaration[] {
  const { key, container } = selectJsonServerContainer(raw);
  const declarations: McpServerDeclaration[] = [];
  for (const [name, value] of Object.entries(container)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const hasEndpoint =
      typeof record.command === "string" || typeof record.url === "string";
    if (!hasEndpoint && key === null) continue;
    if (record.disabled === true) continue;
    declarations.push(buildDeclaration(name, record, source, root));
  }
  return declarations;
}

function extractTomlMcpServers(
  raw: Record<string, unknown>,
  source: McpServerDeclaration["source"],
  root: string = process.cwd(),
): McpServerDeclaration[] {
  const mcp = raw.mcp_servers;
  if (!mcp || typeof mcp !== "object") return [];
  const declarations: McpServerDeclaration[] = [];
  for (const [name, value] of Object.entries(mcp as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    if (record.enabled === false) continue;
    declarations.push(buildDeclaration(name, record, source, root));
  }
  return declarations;
}

export async function discoverMcpDeclarations(options: {
  projectRoot: string;
  codexHome?: string;
  claudeHome?: string;
}): Promise<McpServerDeclaration[]> {
  const root = resolve(options.projectRoot);
  const declarations: McpServerDeclaration[] = [];

  const seenProjectJsonServers = new Set<string>();
  for (const config of PROJECT_JSON_MCP_CONFIGS) {
    const configPath = join(root, ...config.relativePath);
    if (!(await exists(configPath))) continue;
    try {
      const parsed = parseJsonc(await readFile(configPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      for (const decl of extractJsonMcpServers(
        parsed as Record<string, unknown>,
        config.source,
        root,
      )) {
        // The same server is often mirrored across editors; count it once.
        if (seenProjectJsonServers.has(decl.name)) continue;
        seenProjectJsonServers.add(decl.name);
        declarations.push(decl);
      }
    } catch {
      // Ignore malformed JSON here; handled by audit/shield
    }
  }

  const projectCodexToml = join(root, ".codex", "config.toml");
  const projectCodexNames = new Set<string>();
  if (await exists(projectCodexToml)) {
    try {
      const parsed = parseToml(
        await readFile(projectCodexToml, "utf8"),
      ) as Record<string, unknown>;
      if (parsed.mcp_servers && typeof parsed.mcp_servers === "object") {
        for (const name of Object.keys(
          parsed.mcp_servers as Record<string, unknown>,
        )) {
          projectCodexNames.add(name);
        }
      }
      declarations.push(
        ...extractTomlMcpServers(parsed, "codex-project", root),
      );
    } catch {
      // Ignore malformed TOML
    }
  }

  if (options.codexHome) {
    const codexConfig = join(expandHomePath(options.codexHome), "config.toml");
    if (await exists(codexConfig)) {
      try {
        const parsed = parseToml(await readFile(codexConfig, "utf8")) as Record<
          string,
          unknown
        >;
        for (const decl of extractTomlMcpServers(parsed, "codex-home", root)) {
          if (projectCodexNames.has(decl.name)) continue;
          declarations.push(decl);
        }
      } catch {
        // Ignore
      }
    }
  }

  if (options.claudeHome) {
    const seenClaudeServers = new Set<string>();
    for (const claudeJson of resolveClaudeJsonCandidates(options.claudeHome)) {
      if (!(await exists(claudeJson))) continue;
      try {
        const parsed = JSON.parse(await readFile(claudeJson, "utf8")) as Record<
          string,
          unknown
        >;
        for (const decl of extractJsonMcpServers(parsed, "claude-home", root)) {
          if (seenClaudeServers.has(decl.name)) continue;
          seenClaudeServers.add(decl.name);
          declarations.push(decl);
        }
      } catch {
        // Ignore
      }
    }
  }

  return declarations;
}

export function analyzeMcpToolsPayload(
  payload: unknown,
  defaultServer = "default",
): McpToolSchemaMetric[] {
  let pages: McpManifestPage[];
  try {
    pages = readMcpManifest(payload, defaultServer);
  } catch {
    // Preserve the legacy array-only API. Reports use collectMcpEvidence
    // to distinguish malformed input from a measured empty catalog.
    return [];
  }
  return measurePages(pages);
}

function measurePages(pages: McpManifestPage[]): McpToolSchemaMetric[] {
  const metrics: McpToolSchemaMetric[] = [];
  for (const { server, tools } of pages) {
    for (const tool of tools) {
      const name = typeof tool.name === "string" ? tool.name : "unnamed_tool";
      const description =
        typeof tool.description === "string" ? tool.description : "";
      const inputSchema = tool.inputSchema ?? tool.parameters ?? {};
      const serialized = JSON.stringify({
        name,
        description,
        inputSchema,
      });
      const properties =
        inputSchema &&
        typeof inputSchema === "object" &&
        (inputSchema as Record<string, unknown>).properties &&
        typeof (inputSchema as Record<string, unknown>).properties === "object"
          ? Object.keys(
              (inputSchema as Record<string, unknown>).properties as Record<
                string,
                unknown
              >,
            ).length
          : 0;
      const schemaCharacters = serialized.length;
      const estimatedTokens = Math.ceil(schemaCharacters / 4);
      metrics.push({
        server,
        name,
        descriptionCharacters: description.length,
        schemaCharacters,
        propertyCount: properties,
        estimatedTokens,
        bloated: estimatedTokens >= 250 || properties >= 12,
      });
    }
  }
  return metrics.sort(
    (a, b) =>
      b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name),
  );
}

export interface ProbeStdioOptions {
  /** Hard deadline for the whole handshake (default 2500 ms). */
  timeoutMs?: number;
  /** Default probe directory and base for a relative `cwd` (default `process.cwd()`). */
  repoRoot?: string;
  /** Base environment the declaration's `env` is merged over (default `process.env`). */
  baseEnv?: Record<string, string | undefined>;
  /** Platform override, for tests. */
  platform?: NodeJS.Platform;
  /** Command resolver override, for tests. */
  resolveCommand?: typeof resolveSpawnInvocation;
  /** `spawn` override, for tests. */
  spawnImpl?: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => ChildProcess;
}

const MCP_PROTOCOL_VERSION = "2024-11-05";

/**
 * Launch a stdio MCP server and read its `tools/list` schemas.
 *
 * The handshake is strictly sequential, as the MCP lifecycle requires:
 * `initialize` (id 1) → wait for its response → `notifications/initialized`
 * → `tools/list` (id 2) → resolve on the id 2 response. The child always runs
 * with `shell: false`; on Windows the command is first resolved to a native
 * executable or `node <entry-script>` (see `resolveSpawnInvocation`). Any
 * failure, error response, or timeout yields `[]` after bounded shutdown.
 */
export async function probeStdioMcpServer(
  declaration: McpServerDeclaration,
  timeoutOrOptions: number | ProbeStdioOptions = 2500,
): Promise<McpToolSchemaMetric[]> {
  return (await observeStdioServer(declaration, timeoutOrOptions)).tools;
}

interface ObservedTools {
  status: McpObservation["status"];
  tools: McpToolSchemaMetric[];
}

// Environment names are case insensitive on Windows. Do not write untrusted
// keys to ordinary objects or leave competing Path/PATH entries for Node.
function probeEnvironment(
  overrides: McpServerDeclaration["env"],
  options: ProbeStdioOptions,
): Record<string, string> | undefined {
  const win = (options.platform ?? process.platform) === "win32";
  const values = new Map<string, [string, string]>();
  for (const source of [options.baseEnv ?? process.env, overrides ?? {}]) {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      if (
        !key ||
        /[=\0]/.test(key) ||
        typeof value !== "string" ||
        value.includes("\0")
      )
        return;
      if (key === "prototype" || Object.hasOwn(Object.prototype, key)) continue;
      values.set(win ? key.toUpperCase() : key, [key, value]);
    }
  }
  const env = Object.fromEntries(values.values());
  Object.setPrototypeOf(env, null);
  return env;
}

async function observeStdioServer(
  declaration: McpServerDeclaration,
  timeoutOrOptions: number | ProbeStdioOptions,
): Promise<ObservedTools> {
  const options: ProbeStdioOptions =
    typeof timeoutOrOptions === "number"
      ? { timeoutMs: timeoutOrOptions }
      : timeoutOrOptions;
  const timeoutMs = options.timeoutMs ?? 2500;
  const command = declaration.command;
  if (declaration.transport !== "stdio")
    return { status: "unprobed", tools: [] };
  if (!command) return { status: "failed", tools: [] };
  const args = declaration.args ?? [];

  const env = probeEnvironment(declaration.env, options);
  if (!env) return { status: "failed", tools: [] };
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  const cwd = declaration.cwd ? resolve(repoRoot, declaration.cwd) : repoRoot;

  let invocation: SpawnInvocation;
  let executable: string;
  try {
    invocation = await (options.resolveCommand ?? resolveSpawnInvocation)(
      command,
      args,
      {
        env,
        cwd,
        ...(options.platform ? { platform: options.platform } : {}),
      },
    );
    if (invocation.source === "unresolved")
      return { status: "failed", tools: [] };
    executable = await localExecutable(invocation.command, cwd, env);
  } catch {
    return { status: "failed", tools: [] };
  }
  const spawnImpl =
    options.spawnImpl ??
    ((cmd: string, cmdArgs: string[], spawnOptions: SpawnOptions) =>
      spawn(cmd, cmdArgs, spawnOptions));

  return new Promise<ObservedTools>((resolveProbe) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (
      status: McpObservation["status"],
      tools: McpToolSchemaMetric[] = [],
    ) => {
      const result = { status, tools };
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      void closeStdioChild(child).then(() => resolveProbe(result));
    };

    timer = setTimeout(() => finish("timeout"), timeoutMs);

    try {
      child = spawnImpl(executable, invocation.args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
        env,
        cwd,
      });
    } catch {
      finish("failed");
      return;
    }

    const send = (message: Record<string, unknown>): boolean => {
      if (settled) return false;
      try {
        child?.stdin?.write(`${JSON.stringify(message)}\n`);
        return true;
      } catch {
        finish("failed");
        return false;
      }
    };

    child.on("error", () => finish("failed"));
    child.on("close", () => finish("failed"));
    child.stdin?.on("error", () => finish("failed"));

    let initialized = false;
    let buffer = "";
    const handleMessage = (message: Record<string, unknown>) => {
      // Server → client request (e.g. `ping`, `roots/list`): answer politely
      // so strict servers do not stall waiting on us.
      if (typeof message.method === "string") {
        if (message.id !== undefined && message.id !== null) {
          send(
            message.method === "ping"
              ? { jsonrpc: "2.0", id: message.id, result: {} }
              : {
                  jsonrpc: "2.0",
                  id: message.id,
                  error: { code: -32601, message: "Method not found" },
                },
          );
        }
        return;
      }
      if (message.id === 1 && !initialized) {
        if (!message.result || message.error) {
          finish("failed");
          return;
        }
        initialized = true;
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        return;
      }
      if (message.id === 2 && initialized) {
        try {
          if (
            !message.result ||
            message.error ||
            Array.isArray(message.result) ||
            typeof message.result !== "object" ||
            !("tools" in message.result)
          ) {
            finish("failed");
            return;
          }
          // Do not let a server override its identity via payload metadata.
          const pages = readMcpManifest(
            { result: message.result },
            declaration.name,
          );
          finish(
            pages[0]?.partial ? "partial" : "measured",
            measurePages(pages),
          );
        } catch {
          finish("failed");
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && !settled) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.startsWith("{")) {
          try {
            handleMessage(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // Ignore non-JSON log noise on stdout
          }
        }
        newline = buffer.indexOf("\n");
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ctxwise-mcp-xray", version: CTXWISE_VERSION },
      },
    });
  });
}

/** Collect evidence without starting a process unless explicitly requested.
 * Named snapshots take precedence over a live probe of the same declaration. */
export async function collectMcpEvidence(
  declarations: readonly McpServerDeclaration[],
  options: ProbeStdioOptions & {
    schemaPayload?: unknown;
    probeStdio?: boolean;
  } = {},
): Promise<McpEvidence> {
  const observations: McpObservation[] = [];
  const tools: McpToolSchemaMetric[] = [];
  const pages =
    options.schemaPayload === undefined
      ? []
      : readMcpManifest(options.schemaPayload, "schema-file");
  const pending = new Map(pages.map((page) => [page.server, page]));
  function add(server: string, result: ObservedTools) {
    tools.push(...result.tools);
    const { status } = result;
    observations.push({
      server,
      status,
      toolCount:
        status === "measured" || status === "partial"
          ? result.tools.length
          : null,
    });
  }
  function applyPage(page: McpManifestPage) {
    add(page.server, {
      status: page.partial ? "partial" : "measured",
      tools: measurePages([page]),
    });
    pending.delete(page.server);
  }
  for (const declaration of declarations) {
    const page = pending.get(declaration.name);
    if (page) applyPage(page);
    else if (options.probeStdio)
      add(declaration.name, await observeStdioServer(declaration, options));
    else add(declaration.name, { status: "unprobed", tools: [] });
  }
  for (const page of pending.values()) applyPage(page);
  return { observations, tools };
}

function reportEvidence(
  declarations: McpServerDeclaration[],
  tools: McpToolSchemaMetric[],
  observations?: McpObservation[],
): McpReportEvidence {
  const counts = new Map<string, number>();
  for (const tool of tools)
    counts.set(tool.server, (counts.get(tool.server) ?? 0) + 1);
  const rows = observations
    ? [...observations]
    : [...counts].map(([server, toolCount]) => ({
        server,
        toolCount,
        status: "measured" as const,
      }));
  const missing = new Map<string, number>();
  for (const row of rows)
    missing.set(row.server, (missing.get(row.server) ?? 0) + 1);
  for (const { name } of declarations) {
    const count = missing.get(name) ?? 0;
    if (count) missing.set(name, count - 1);
    else rows.push({ server: name, status: "unprobed", toolCount: null });
  }
  const complete =
    rows.length > 0 && rows.every((row) => row.status === "measured");
  const anyObserved = rows.some(
    (row) => row.status === "measured" || row.status === "partial",
  );
  return {
    coverage: complete ? "complete" : anyObserved ? "partial" : "unknown",
    provenance: complete ? "estimated" : "unknown",
    observations: rows.map(({ server, status, toolCount }) => ({
      server: publicMcpName(server),
      status,
      toolCount,
    })),
    serversDeclared: declarations.map(({ name, transport, source }) => ({
      name: publicMcpName(name),
      transport,
      source,
    })),
  };
}

function publicMetric(metric: McpToolSchemaMetric): McpToolSchemaMetric {
  const {
    name,
    server,
    descriptionCharacters,
    schemaCharacters,
    propertyCount,
    estimatedTokens,
    bloated,
  } = metric;
  return {
    name: publicMcpName(name),
    server: publicMcpName(server),
    descriptionCharacters,
    schemaCharacters,
    propertyCount,
    estimatedTokens,
    bloated,
  };
}

export function buildMcpXrayReport(input: {
  declarations: McpServerDeclaration[];
  tools: McpToolSchemaMetric[];
  observations?: McpObservation[];
}): McpXrayReport {
  const evidence = reportEvidence(
    input.declarations,
    input.tools,
    input.observations,
  );
  const complete = evidence.coverage === "complete";
  const toolsAnalyzed = input.tools
    .map(publicMetric)
    .sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  const bloatedTools = toolsAnalyzed.filter((tool) => tool.bloated);
  const totalSchemaCharacters = complete
    ? toolsAnalyzed.reduce((sum, t) => sum + t.schemaCharacters, 0)
    : null;
  const estimatedTotalSchemaTokens = complete
    ? toolsAnalyzed.reduce((sum, t) => sum + t.estimatedTokens, 0)
    : null;
  const treeShakePotentialTokens = complete
    ? bloatedTools.reduce((sum, t) => sum + t.estimatedTokens, 0)
    : null;
  const recommendations: string[] = [];
  if (!complete)
    recommendations.push(
      "Schema totals are unknown. Supply complete named snapshots with --schema-file or use --probe-stdio for trusted local servers.",
    );
  if (bloatedTools.length)
    recommendations.push(
      "Review heavy tools against the capabilities your tasks require before removing any.",
    );
  if (estimatedTotalSchemaTokens !== null && estimatedTotalSchemaTokens > 3000)
    recommendations.push("Consider separate MCP profiles for different tasks.");
  return {
    ...evidence,
    toolsAnalyzed,
    totalSchemaCharacters,
    estimatedTotalSchemaTokens,
    bloatedTools,
    treeShakePotentialTokens,
    recommendations,
  };
}

function renderObservations(report: McpReportEvidence): string[] {
  return report.observations.map(
    ({ server, status, toolCount }) =>
      "- " +
      server +
      " · " +
      status +
      (toolCount === null ? "" : " · " + toolCount + " tools"),
  );
}

export function renderMcpXrayReport(report: McpXrayReport): string {
  const total =
    report.estimatedTotalSchemaTokens === null
      ? "schema tokens unknown"
      : "~" +
        report.estimatedTotalSchemaTokens.toLocaleString("en-US") +
        " schema tokens (estimated)";
  const lines = [
    `CtxWise mcp-xray · ${report.serversDeclared.length} MCP servers declared · coverage ${report.coverage} · ${total}`,
    ...renderObservations(report),
  ];

  if (report.toolsAnalyzed.length > 0) {
    lines.push("", "Heaviest MCP tool schemas:");
    for (const tool of report.toolsAnalyzed.slice(0, 10)) {
      const badge = tool.bloated ? " [BLOATED]" : "";
      lines.push(
        `- ~${tool.estimatedTokens.toLocaleString("en-US")} tokens · ${tool.server}/${tool.name} (${tool.propertyCount} params, ${tool.schemaCharacters.toLocaleString("en-US")} chars)${badge}`,
      );
    }
  }

  if (
    report.treeShakePotentialTokens !== null &&
    report.treeShakePotentialTokens > 0
  ) {
    lines.push(
      "",
      `Tree-shaking potential: ~${report.treeShakePotentialTokens.toLocaleString("en-US")} estimated schema tokens in heavy tools. Actual savings depend on usage.`,
    );
  }

  if (report.recommendations.length > 0) {
    lines.push("", "Recommendations:");
    for (const rec of report.recommendations) {
      lines.push(`- ${rec}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formatTomlMcpHeaderKey(serverName: string): string {
  return /^[A-Za-z0-9_-]+$/.test(serverName)
    ? serverName
    : JSON.stringify(serverName);
}

function disableServerInTomlContent(
  content: string,
  serverName: string,
): { updated: string; changed: boolean } {
  const escaped = escapeRegExp(serverName);
  const headerRegex = new RegExp(
    `^\\s*\\[mcp_servers\\.(?:"${escaped}"|'${escaped}'|${escaped})\\]\\s*(?:#.*)?$`,
  );
  const lines = content.split(/\r?\n/);
  const headerIdx = lines.findIndex((line) => headerRegex.test(line));

  if (headerIdx === -1) {
    const trimmed = content.trimEnd();
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    const formattedKey = formatTomlMcpHeaderKey(serverName);
    return {
      updated: `${prefix}[mcp_servers.${formattedKey}]\nenabled = false\n`,
      changed: true,
    };
  }

  let nextSectionIdx = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (
      /^\s*\[[^[\]]+\]\s*(?:#.*)?$/.test(lines[i]!) &&
      !lines[i]!.includes("=")
    ) {
      nextSectionIdx = i;
      break;
    }
  }

  for (let i = headerIdx + 1; i < nextSectionIdx; i++) {
    if (/^\s*enabled\s*=/.test(lines[i]!)) {
      if (/^\s*enabled\s*=\s*false\b/.test(lines[i]!)) {
        return { updated: content, changed: false };
      }
      lines[i] = "enabled = false";
      return { updated: `${lines.join("\n").trimEnd()}\n`, changed: true };
    }
  }

  lines.splice(headerIdx + 1, 0, "enabled = false");
  return { updated: `${lines.join("\n").trimEnd()}\n`, changed: true };
}

function pruneFailure(): never {
  throw new Error(
    "Could not update MCP configuration. Review local files and backups before retrying.",
  );
}

async function savePruneBackup(
  file: string,
  original: string,
): Promise<string> {
  let suffix = ".bak";
  const options = { flag: "wx", mode: 0o600 };
  try {
    await writeFile(file + suffix, original, options);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      !(await lstat(file + suffix).catch(pruneFailure)).isFile()
    )
      pruneFailure();
    suffix += "." + randomUUID();
    await writeFile(file + suffix, original, options).catch(pruneFailure);
  }
  return suffix;
}

export async function pruneMcpServers(options: {
  projectRoot: string;
  codexHome?: string;
  claudeHome?: string;
  disableServers?: string[];
  tools?: McpToolSchemaMetric[];
  observations?: McpObservation[];
  dryRun?: boolean;
  backup?: boolean;
}): Promise<McpPruneReport> {
  const root = resolve(options.projectRoot);
  const dryRun = Boolean(options.dryRun);
  const createBackup = options.backup !== false;
  const declarations = await discoverMcpDeclarations({
    projectRoot: root,
    ...(options.codexHome ? { codexHome: options.codexHome } : {}),
    ...(options.claudeHome ? { claudeHome: options.claudeHome } : {}),
  });
  const tools = options.tools ?? [];
  const bloatedTools = tools.filter((t) => t.bloated);

  const requestedDisable = [
    ...new Set(
      (options.disableServers ?? [])
        .flatMap((entry) => entry.split(","))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];

  const evidence = reportEvidence(declarations, tools, options.observations);
  const candidateServers = [
    ...new Set(
      bloatedTools
        .map((tool) => tool.server)
        .filter((name) => declarations.some((d) => d.name === name)),
    ),
  ];

  const modifiedFiles: McpPruneFileChange[] = [];
  const disabledServers = new Set<string>();

  if (requestedDisable.length > 0) {
    for (const config of PROJECT_JSON_MCP_CONFIGS) {
      const jsonPath = join(root, ...config.relativePath);
      if (!(await exists(jsonPath))) continue;
      const rawText = await readFile(jsonPath, "utf8").catch(pruneFailure);
      let parsed: unknown;
      try {
        parsed = parseJsonc(rawText);
      } catch {
        // A malformed config cannot supply a matching editable declaration.
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      // Edits the container in place, so whichever top-level key the file
      // used ("mcpServers" or VS Code's "servers") is preserved on write.
      const { container } = selectJsonServerContainer(
        parsed as Record<string, unknown>,
      );
      const removedHere: string[] = [];
      for (const name of requestedDisable) {
        if (Object.prototype.hasOwnProperty.call(container, name)) {
          delete container[name];
          removedHere.push(name);
        }
      }
      if (removedHere.length > 0) {
        const suffix =
          !dryRun && createBackup
            ? await savePruneBackup(jsonPath, rawText)
            : null;
        if (!dryRun) {
          await writeFile(
            jsonPath,
            `${JSON.stringify(parsed, null, 2)}\n`,
            "utf8",
          ).catch(pruneFailure);
        }
        for (const name of removedHere) disabledServers.add(name);
        modifiedFiles.push({
          path: config.relativePath.join("/"),
          backupPath: suffix ? config.relativePath.join("/") + suffix : null,
          disabledServers: removedHere,
          dryRun,
        });
      }
    }

    const projectCodexToml = join(root, ".codex", "config.toml");
    const codexDeclaredNames = new Set(
      declarations
        .filter(
          (d) => d.source === "codex-project" || d.source === "codex-home",
        )
        .map((d) => d.name),
    );
    const tomlTargets = requestedDisable.filter((name) =>
      codexDeclaredNames.has(name),
    );

    if (tomlTargets.length > 0) {
      const hadToml = await exists(projectCodexToml);
      const originalToml = hadToml
        ? await readFile(projectCodexToml, "utf8").catch(pruneFailure)
        : "";
      let updatedToml = originalToml;
      const disabledInToml: string[] = [];

      for (const name of tomlTargets) {
        const res = disableServerInTomlContent(updatedToml, name);
        if (res.changed) {
          updatedToml = res.updated;
          disabledInToml.push(name);
          disabledServers.add(name);
        }
      }

      if (disabledInToml.length > 0) {
        const suffix =
          !dryRun && createBackup && hadToml
            ? await savePruneBackup(projectCodexToml, originalToml)
            : null;
        if (!dryRun) {
          await mkdir(dirname(projectCodexToml), { recursive: true }).catch(
            pruneFailure,
          );
          await writeFile(projectCodexToml, updatedToml, "utf8").catch(
            pruneFailure,
          );
        }
        modifiedFiles.push({
          path: ".codex/config.toml",
          backupPath: suffix ? ".codex/config.toml" + suffix : null,
          disabledServers: disabledInToml,
          dryRun,
        });
      }
    }
  }

  // A requested name alone is not evidence that any schemas were removed.
  // Never claim a gain in inspect mode, on a failed edit or on partial data.
  const estimatedSavedTokens =
    evidence.coverage === "complete" &&
    disabledServers.size > 0 &&
    requestedDisable.every(
      (name) =>
        disabledServers.has(name) &&
        declarations.filter((d) => d.name === name).length === 1 &&
        evidence.observations.some(
          (row) => row.server === name && row.status === "measured",
        ),
    )
      ? tools
          .filter((t) => disabledServers.has(t.server))
          .reduce((sum, t) => sum + t.estimatedTokens, 0)
      : null;

  const recommendations: string[] = [];
  if (!requestedDisable.length && candidateServers.length) {
    recommendations.push(
      "Review the listed servers for required tools before using --disable with --dry-run.",
    );
  } else if (requestedDisable.length && !disabledServers.size) {
    recommendations.push(
      "None of the requested servers were active in editable project configurations.",
    );
  }
  if (!declarations.length && !evidence.observations.length)
    recommendations.push(
      "No active MCP servers were discovered in this scope.",
    );
  else if (evidence.coverage !== "complete")
    recommendations.push(
      "Schema weights are unknown for one or more servers. Supply a complete named --schema-file or use --probe-stdio for trusted local servers.",
    );
  return {
    ...evidence,
    mode: requestedDisable.length > 0 ? "prune" : "inspect",
    dryRun,
    candidateServers: candidateServers.map(publicMcpName),
    disabledServers: [...disabledServers].map(publicMcpName),
    modifiedFiles: modifiedFiles.map((file) => ({
      ...file,
      disabledServers: file.disabledServers.map(publicMcpName),
    })),
    bloatedTools: bloatedTools.map(publicMetric),
    estimatedSavedTokens,
    recommendations,
  };
}

export function renderMcpPruneReport(report: McpPruneReport): string {
  const modeLabel =
    report.mode === "prune"
      ? `${report.disabledServers.length} servers disabled${report.dryRun ? " (dry-run)" : ""}`
      : `${report.candidateServers.length} measured candidates for review`;
  const savings =
    report.estimatedSavedTokens === null
      ? "schema reduction unknown"
      : "~" +
        report.estimatedSavedTokens.toLocaleString("en-US") +
        " estimated schema tokens removed" +
        (report.dryRun ? " (projected)" : "");
  const lines = [
    `CtxWise mcp-prune · ${modeLabel} · coverage ${report.coverage} · ${savings}`,
    ...renderObservations(report),
  ];

  if (report.modifiedFiles.length > 0) {
    lines.push("", "Updated configuration files:");
    for (const file of report.modifiedFiles) {
      const backupNote = file.backupPath ? ` (backup: ${file.backupPath})` : "";
      lines.push(
        `- ${file.path}: disabled ${file.disabledServers.join(", ")}${file.dryRun ? " [dry-run]" : ""}${backupNote}`,
      );
    }
  } else if (report.candidateServers.length > 0) {
    lines.push("", "Candidate MCP servers to prune:");
    for (const name of report.candidateServers) {
      const decl = report.serversDeclared.find((d) => d.name === name);
      const sourceInfo = decl ? ` (${decl.source} · ${decl.transport})` : "";
      lines.push(`- ${name}${sourceInfo}`);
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

export interface McpDietWrapperOptions {
  /** Maximum characters for tool and property descriptions (`--max-desc`, default `160`). */
  maxDescChars?: number;
  /** Maximum tool result size in KiB before spilling (`--max-result-kb`, default `512`). */
  maxResultKb?: number;
  /** Redact leaked credentials in tool call outputs (`--redact-secrets`, default `true`). */
  redactSecrets?: boolean;
  /** Restrict wrapped servers to read-only tools (`--read-only`, default `false`). */
  readOnly?: boolean;
  /** Package specifier passed to `npx -y` (default `"@framy2/mcp-diet@0.3.1"`). */
  mcpDietPackage?: string;
  /** Top-level JSON key (`"mcpServers"` for `.mcp.json`/Cursor, `"servers"` for VS Code). */
  containerKey?: "mcpServers" | "servers";
  /** Optional allowlist of server names to include in the generated snippet. */
  serverNames?: readonly string[];
}

export interface McpDietWrappedServerConfig {
  type?: "stdio";
  command: "npx";
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export type McpDietSkipReason =
  | "http"
  | "unknown-transport"
  | "already-wrapped"
  | "missing-command"
  | "excluded"
  | "unsafe-config"
  | "duplicate";

export interface McpDietSkippedServer {
  name: string;
  reason: McpDietSkipReason;
}

export interface McpDietWrapperSnippet {
  containerKey: "mcpServers" | "servers";
  mcpServers: Record<string, McpDietWrappedServerConfig>;
  wrappedServers: string[];
  skippedServers: McpDietSkippedServer[];
  json: string;
  toml: string;
}

const MCP_DIET_RUNNERS = new Set([
  "npx",
  "npm",
  "bunx",
  "bun",
  "pnpx",
  "pnpm",
  "yarn",
  "node",
  "cmd",
]);

function normalizeCommandBasename(command: string): string {
  const trimmed = command.trim().replace(/^["']|["']$/g, "");
  const base = trimmed.replaceAll("\\", "/").split("/").pop() ?? "";
  return base.toLowerCase().replace(/\.(?:cmd|exe|bat|ps1|com)$/, "");
}

function isMcpDietSpecifier(token: string): boolean {
  const trimmed = token.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return false;
  const normalized = trimmed.replaceAll("\\", "/").toLowerCase();
  const stripped = normalized.replace(/\.(?:cmd|exe|bat|ps1|com)$/, "");
  const base = stripped.split("/").pop() ?? "";
  if (base === "mcp-diet") return true;
  if (/^(?:@framy2\/)?mcp-diet(?:@[^\s/]+)?$/.test(stripped)) return true;
  return /(?:^|\/)(?:@framy2\/)?mcp-diet\/(?:dist|bin|src)\/[^/]+\.(?:js|cjs|mjs|ts)$/.test(
    stripped,
  );
}

function isAlreadyWrappedWithMcpDiet(decl: McpServerDeclaration): boolean {
  if (decl.command && isMcpDietSpecifier(decl.command)) {
    return true;
  }
  const base = decl.command ? normalizeCommandBasename(decl.command) : "";
  if (!MCP_DIET_RUNNERS.has(base)) {
    return false;
  }
  for (const arg of decl.args ?? []) {
    if (arg === "--") break;
    if (isMcpDietSpecifier(arg)) return true;
  }
  return false;
}

/** A preview may contain executable names and known package/module arguments.
 * Skip unrelated opaque arguments rather than guessing which are passwords. */
function safeWrapperCommand(command: string, args: string[]): boolean {
  if (!isMcpIdentifier(command)) return false;
  const base = normalizeCommandBasename(command);
  const pkg = /^(?:@[a-z0-9._-]+\/)?[a-z0-9_][a-z0-9._-]*(?:@[a-z0-9._-]+)?$/i;
  const safePackage = (value: string) =>
    pkg.test(value) && isMcpIdentifier(value.replace(/@[^/@]+$/, ""));
  if (!args.length) return true;
  if (["npx", "bunx", "pnpx", "uvx"].includes(base)) {
    const index = ["-y", "--yes"].includes(args[0]!) ? 1 : 0;
    if (!args[index] || !safePackage(args[index])) return false;
    return args
      .slice(index + 1)
      .every(
        (arg) =>
          arg === "--" ||
          arg === "mcp-diet" ||
          /^--(?:read-only|stdio|verbose|quiet)$/.test(arg),
      );
  }
  if (["node", "python", "python3", "deno", "bun"].includes(base)) {
    if (args.length === 2 && args[0] === "-m") return isMcpIdentifier(args[1]);
    return (
      args.length === 1 &&
      /^(?:\.\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:js|ts|mjs|cjs|py)$/.test(args[0]!)
    );
  }
  // Existing named flags with a non-sensitive, bounded label are safe.
  return args.length === 2 && args[0] === "--label" && isMcpIdentifier(args[1]);
}

/**
 * Generate ready-to-paste `.mcp.json` (or `.vscode/mcp.json`) wrapper entries
 * routing stdio MCP servers through `@framy2/mcp-diet@0.3.1`, skipping HTTP/SSE
 * servers and servers already wrapped with `mcp-diet`.
 */
export function generateMcpDietWrapperSnippet(
  declarations: readonly McpServerDeclaration[],
  options: McpDietWrapperOptions = {},
): McpDietWrapperSnippet {
  const maxDescChars = options.maxDescChars ?? 160;
  if (!Number.isInteger(maxDescChars) || maxDescChars <= 0) {
    throw new Error("maxDescChars must be a positive integer.");
  }
  const maxResultKb = options.maxResultKb ?? 512;
  if (!Number.isFinite(maxResultKb) || maxResultKb <= 0) {
    throw new Error("maxResultKb must be a positive number.");
  }
  const redactSecrets = options.redactSecrets ?? true;
  const readOnly = options.readOnly ?? false;
  const mcpDietPackage = (
    options.mcpDietPackage ?? "@framy2/mcp-diet@0.3.1"
  ).trim();
  if (
    !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[a-z0-9._-]+)?$/i.test(
      mcpDietPackage,
    )
  ) {
    throw new Error("mcpDietPackage must be a non-empty string.");
  }
  const containerKey = options.containerKey ?? "mcpServers";
  const allowedNames = options.serverNames
    ? new Set(options.serverNames)
    : null;

  const wrappedEntries = new Map<string, McpDietWrappedServerConfig>();
  const codexEntries = new Map<
    string,
    { command: string; args: string[]; env_vars?: string[]; cwd?: string }
  >();
  const wrappedServers: string[] = [];
  const skippedServers: McpDietSkippedServer[] = [];
  const seenNames = new Set<string>();

  for (const decl of declarations) {
    if (!isMcpIdentifier(decl.name)) {
      skippedServers.push({ name: "[redacted]", reason: "unsafe-config" });
      continue;
    }
    if (allowedNames && !allowedNames.has(decl.name)) {
      skippedServers.push({ name: decl.name, reason: "excluded" });
      continue;
    }
    if (seenNames.has(decl.name)) {
      skippedServers.push({ name: decl.name, reason: "duplicate" });
      continue;
    }
    seenNames.add(decl.name);

    if (decl.transport === "http") {
      skippedServers.push({ name: decl.name, reason: "http" });
      continue;
    }
    if (decl.transport !== "stdio") {
      skippedServers.push({ name: decl.name, reason: "unknown-transport" });
      continue;
    }
    const command = decl.command?.trim();
    if (!command) {
      skippedServers.push({ name: decl.name, reason: "missing-command" });
      continue;
    }
    if (isAlreadyWrappedWithMcpDiet(decl)) {
      skippedServers.push({ name: decl.name, reason: "already-wrapped" });
      continue;
    }

    const keys = [
      ...new Set([...Object.keys(decl.env ?? {}), ...(decl.envVars ?? [])]),
    ];
    if (
      keys.some((key) => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(key)) ||
      !safeWrapperCommand(command, decl.args ?? []) ||
      (decl.cwd && /:\/\/|[\n\r\x00?]/.test(decl.cwd))
    ) {
      skippedServers.push({ name: decl.name, reason: "unsafe-config" });
      continue;
    }
    const args: string[] = [
      "-y",
      mcpDietPackage,
      "--max-desc",
      String(maxDescChars),
      "--max-result-kb",
      String(maxResultKb),
    ];
    if (redactSecrets) {
      args.push("--redact-secrets");
    }
    if (readOnly) {
      args.push("--read-only");
    }
    args.push("--", command, ...(decl.args ?? []));

    const entry: McpDietWrappedServerConfig = {
      ...(containerKey === "servers" ? { type: "stdio" as const } : {}),
      command: "npx",
      args,
      ...(keys.length
        ? {
            env: Object.fromEntries(
              keys.map((key) => {
                const ref = decl.env?.[key];
                const safeRef =
                  ref && /^\$\{(?:env:)?[A-Za-z_][A-Za-z_0-9]*\}$/.test(ref)
                    ? ref
                    : "${" +
                      (containerKey === "servers" ? "env:" : "") +
                      key +
                      "}";
                return [key, safeRef];
              }),
            ),
          }
        : {}),
      ...(decl.cwd ? { cwd: decl.cwd } : {}),
    };
    codexEntries.set(decl.name, {
      command: "npx",
      args,
      ...(keys.length ? { env_vars: keys } : {}),
      ...(decl.cwd ? { cwd: decl.cwd } : {}),
    });
    wrappedEntries.set(decl.name, entry);
    wrappedServers.push(decl.name);
  }

  const mcpServers = Object.fromEntries(wrappedEntries);
  const json = `${JSON.stringify({ [containerKey]: mcpServers }, null, 2)}\n`;

  return {
    containerKey,
    mcpServers,
    wrappedServers,
    skippedServers,
    json,
    toml: codexEntries.size
      ? stringifyToml({ mcp_servers: Object.fromEntries(codexEntries) })
      : "",
  };
}
