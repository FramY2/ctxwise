/** Handle external schema payloads as untrusted data. Only identifiers and
 * numeric metrics may cross the report boundary. */
const namePattern = /^(?:@[a-z0-9._-]+\/)?[a-z0-9_][a-z0-9._-]{0,127}$/i;
const credentialPattern =
  /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{12}|xox[baprs]-|eyJ[a-z0-9_-]+\.)/i;

export function isMcpIdentifier(value: unknown): boolean {
  return (
    typeof value === "string" &&
    namePattern.test(value) &&
    !credentialPattern.test(value)
  );
}

export function publicMcpName(value: string): string {
  return isMcpIdentifier(value) ? value : "[redacted]";
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export interface McpManifestPage {
  server: string;
  tools: Record<string, unknown>[];
  partial: boolean;
}

function readPage(
  input: unknown,
  fallback: string,
  strict: boolean,
): McpManifestPage {
  const envelope = Array.isArray(input) ? { tools: input } : input;
  if (
    !record(envelope) ||
    "error" in envelope ||
    ("tools" in envelope && "result" in envelope)
  ) {
    throw new Error("Invalid MCP manifest envelope.");
  }
  const body = "result" in envelope ? envelope.result : envelope;
  const server = envelope.server ?? fallback;
  if (
    !record(body) ||
    "error" in body ||
    !Array.isArray(body.tools) ||
    typeof server !== "string" ||
    (strict && !isMcpIdentifier(server))
  ) {
    throw new Error("Invalid MCP manifest, expected a tools/list array.");
  }
  const names = new Set<string>();
  const tools: Record<string, unknown>[] = [];
  for (const tool of body.tools) {
    if (
      !record(tool) ||
      typeof tool.name !== "string" ||
      !tool.name.trim() ||
      (strict && !isMcpIdentifier(tool.name)) ||
      names.has(tool.name) ||
      ("description" in tool && typeof tool.description !== "string") ||
      ("inputSchema" in tool && !record(tool.inputSchema)) ||
      ("parameters" in tool && !record(tool.parameters))
    ) {
      throw new Error("Invalid or duplicate tool in MCP manifest.");
    }
    names.add(tool.name);
    tools.push(tool);
  }
  const partial = body.nextCursor != null || envelope.nextCursor != null;
  if (strict && partial)
    throw new Error(
      "Incomplete MCP manifest. Supply all pages without nextCursor.",
    );
  return { server, tools, partial };
}

export function readMcpManifest(
  input: unknown,
  defaultServer: string,
  strict = false,
): McpManifestPage[] {
  if (record(input) && "servers" in input) {
    if (
      !record(input.servers) ||
      !Object.keys(input.servers).length ||
      "result" in input ||
      "tools" in input ||
      "error" in input ||
      input.nextCursor != null
    ) {
      throw new Error("Invalid MCP manifest server map.");
    }
    return Object.entries(input.servers).map(([server, payload]) => {
      const page = readPage(payload, server, strict);
      if (page.server !== server)
        throw new Error("Conflicting MCP manifest server identifiers.");
      return page;
    });
  }
  return [readPage(input, defaultServer, strict)];
}
