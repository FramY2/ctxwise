import { isMcpIdentifier, readMcpManifest } from "./mcp-manifest.js";
import { analyzeMcpToolsPayload } from "./mcp-xray.js";

export interface McpManifestComparison {
  passed: boolean;
  before: { toolCount: number; estimatedTokens: number };
  after: { toolCount: number; estimatedTokens: number };
  estimatedTokenDelta: number;
  added: string[];
  removed: string[];
  missingRequired: string[];
}

function inventory(input: unknown) {
  const tools = new Map<string, string>();
  let estimatedTokens = 0;
  // Anonymous single-server fixtures have no prefix. A literal "default"
  // server in a multi-server manifest still keeps its identity.
  const anonymous =
    Array.isArray(input) ||
    (input !== null &&
      typeof input === "object" &&
      !("servers" in input) &&
      !("server" in input));
  for (const page of readMcpManifest(input, "default", true)) {
    for (const metric of analyzeMcpToolsPayload(page.tools, page.server)) {
      const key = anonymous ? metric.name : page.server + "/" + metric.name;
      if (tools.has(key))
        throw new Error("Duplicate identifier in MCP manifest.");
      tools.set(key, metric.name);
      estimatedTokens += metric.estimatedTokens;
    }
  }
  return { tools, summary: { toolCount: tools.size, estimatedTokens } };
}

/** Compare explicit, complete snapshots. This never discovers or starts servers. */
export function compareMcpManifests(
  baseline: unknown,
  candidate: unknown,
  mustKeep: readonly string[] = [],
): McpManifestComparison {
  const before = inventory(baseline);
  const after = inventory(candidate);
  const missingRequired: string[] = [];
  for (const required of new Set(mustKeep)) {
    // Both sides of server/tool can be scoped. Skip only the server's scope.
    const slash = required.indexOf(
      "/",
      required.startsWith("@") ? required.indexOf("/") + 1 : 0,
    );
    if (
      !isMcpIdentifier(required) &&
      !(
        slash > 0 &&
        isMcpIdentifier(required.slice(0, slash)) &&
        isMcpIdentifier(required.slice(slash + 1))
      )
    ) {
      throw new Error("Invalid required MCP tool identifier.");
    }
    const matches = (map: Map<string, string>) =>
      [...map].filter(([key, name]) => key === required || name === required);
    const previous = matches(before.tools);
    const current = matches(after.tools);
    if (previous.length > 1 || current.length > 1)
      throw new Error("Ambiguous required tool. Qualify it as server/tool.");
    const key = previous[0]?.[0] ?? current[0]?.[0];
    if (!key || !after.tools.has(key)) missingRequired.push(required);
  }
  return {
    passed: missingRequired.length === 0,
    before: before.summary,
    after: after.summary,
    estimatedTokenDelta:
      after.summary.estimatedTokens - before.summary.estimatedTokens,
    added: [...after.tools.keys()]
      .filter((name) => !before.tools.has(name))
      .sort(),
    removed: [...before.tools.keys()]
      .filter((name) => !after.tools.has(name))
      .sort(),
    missingRequired: missingRequired.sort(),
  };
}

export function renderMcpManifestComparison(
  report: McpManifestComparison,
): string {
  const { before, after, estimatedTokenDelta } = report;
  return [
    "CtxWise mcp-compare · " + (report.passed ? "PASS" : "FAIL"),
    "Tools: " + before.toolCount + " -> " + after.toolCount,
    "Estimated schema tokens: " +
      before.estimatedTokens +
      " -> " +
      after.estimatedTokens +
      " (delta " +
      (estimatedTokenDelta > 0 ? "+" : "") +
      estimatedTokenDelta +
      ")",
    "Added: " + (report.added.join(", ") || "none"),
    "Removed: " + (report.removed.join(", ") || "none"),
    "Missing required tools: " + (report.missingRequired.join(", ") || "none"),
    "",
  ].join("\n");
}
