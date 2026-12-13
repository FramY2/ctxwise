import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import {
  analyzeMcpToolsPayload,
  buildMcpXrayReport,
  collectMcpEvidence,
  generateMcpDietWrapperSnippet,
  pruneMcpServers,
  renderMcpPruneReport,
  renderMcpXrayReport,
  type McpServerDeclaration,
} from "../../src/mcp-xray.js";
import { withTempDir } from "../support/temp.js";

const local: McpServerDeclaration = {
  source: "project-mcp-json",
  name: "local",
  transport: "stdio",
  command: "secret-command",
  cwd: "/private/local",
  args: ["--token", "private-arg"],
  env: { KEY: "private-env" },
};
const remote: McpServerDeclaration = {
  source: "project-mcp-json",
  name: "remote",
  transport: "http",
  url: "https://private-url?key=private-query",
};

describe("Public MCP evidence", () => {
  it("does not recommend probing a project with no active servers", async () => {
    await withTempDir("ctxwise-no-servers-", async (projectRoot) => {
      const report = await pruneMcpServers({ projectRoot });
      expect(report.coverage).toBe("unknown");
      expect(renderMcpPruneReport(report)).toContain("No active MCP servers");
      expect(renderMcpPruneReport(report)).not.toContain("--probe-stdio");
    });
  });
  it("preserves an earlier backup on repeated JSON and TOML changes", async () => {
    await withTempDir("ctxwise-prune-again-", async (projectRoot) => {
      await mkdir(join(projectRoot, ".codex"));
      for (const [file, body] of [
        [
          ".mcp.json",
          JSON.stringify({ mcpServers: { local: { command: "node" } } }),
        ],
        [".codex/config.toml", '[mcp_servers.other]\ncommand="node"\n'],
      ] as const) {
        await writeFile(join(projectRoot, file), body);
        await writeFile(join(projectRoot, file + ".bak"), "initial");
      }
      const report = await pruneMcpServers({
        projectRoot,
        disableServers: ["local", "other"],
      });
      expect(report.modifiedFiles).toHaveLength(2);
      for (const row of report.modifiedFiles) {
        expect(
          await readFile(join(projectRoot, row.path + ".bak"), "utf8"),
        ).toBe("initial");
        expect(row.backupPath).toMatch(/\.bak\.[a-f0-9-]+$/);
        expect(
          await readFile(join(projectRoot, row.backupPath!), "utf8"),
        ).toContain("node");
      }
    });
  });
  it("only attributes savings to confirmed changes with matching, complete evidence", async () => {
    await withTempDir("ctxwise-prune-evidence-", async (projectRoot) => {
      await writeFile(
        join(projectRoot, ".mcp.json"),
        JSON.stringify({ mcpServers: { local } }),
      );
      const evidence = await collectMcpEvidence([local], {
        schemaPayload: { server: "local", tools: [{ name: "restore" }] },
      });
      const request = { projectRoot, ...evidence, disableServers: ["local"] };
      const preview = await pruneMcpServers({ ...request, dryRun: true });
      expect(preview.estimatedSavedTokens).toBe(
        evidence.tools[0]?.estimatedTokens,
      );
      await mkdir(join(projectRoot, ".mcp.json.bak"));
      await expect(pruneMcpServers(request)).rejects.toThrow(
        "Could not update MCP configuration",
      );
    });
  });

  it("keeps duplicate declarations visible and never counts one snapshot twice", async () => {
    const declarations = [
      local,
      { ...local, source: "codex-project" as const },
    ];
    const evidence = await collectMcpEvidence(declarations, {
      schemaPayload: { server: "local", tools: [{ name: "restore" }] },
    });
    const report = buildMcpXrayReport({ declarations, ...evidence });
    expect(report.coverage).toBe("partial");
    expect(report.estimatedTotalSchemaTokens).toBeNull();
    expect(report.toolsAnalyzed).toHaveLength(1);
    expect(report.observations).toHaveLength(2);
  });

  it("only exposes server identifiers and metrics, never declaration fields or arbitrary fixture data", async () => {
    const declarations = [local, remote];
    const evidence = await collectMcpEvidence(declarations, {
      schemaPayload: {
        server: "local",
        tools: [
          {
            name: "list",
            description: "private-description",
            _precomputed: { name: "private-injected", env: "private-extra" },
          },
        ],
      },
    });
    const report = buildMcpXrayReport({ declarations, ...evidence });
    expect(report.serversDeclared).toEqual(
      declarations.map(({ source, name, transport }) => ({
        source,
        name,
        transport,
      })),
    );
    expect(report.toolsAnalyzed[0]?.name).toBe("list");
    expect(report).toMatchObject({
      coverage: "partial",
      estimatedTotalSchemaTokens: null,
      totalSchemaCharacters: null,
      treeShakePotentialTokens: null,
    });
    expect(report.observations).toMatchObject([
      { server: "local", status: "measured", toolCount: 1 },
      { server: "remote", status: "unprobed", toolCount: null },
    ]);
    const rendered = renderMcpXrayReport(report);
    expect(rendered).toContain("partial");
    expect(JSON.stringify(report) + rendered).not.toMatch(
      /secret-command|private-|\/private/,
    );
    await withTempDir("ctxwise-private-", async (projectRoot) => {
      await writeFile(
        join(projectRoot, ".mcp.json"),
        JSON.stringify({ mcpServers: { local, remote } }),
      );
      const prune = await pruneMcpServers({
        projectRoot,
        ...evidence,
        disableServers: ["local"],
        dryRun: true,
      });
      expect(prune.estimatedSavedTokens).toBeNull();
      expect(prune.modifiedFiles[0]?.path).toBe(".mcp.json");
      expect(JSON.stringify(prune) + renderMcpPruneReport(prune)).not.toMatch(
        /secret-command|private-|\/private|ctxwise-private-/,
      );
    });
  });
  it("separates unknown, measured zero, unfinished pages and failures", async () => {
    for (const [options, status, coverage, tokens] of [
      [{}, "unprobed", "unknown", null],
      [
        { schemaPayload: { server: "local", tools: [] } },
        "measured",
        "complete",
        0,
      ],
      [
        {
          schemaPayload: {
            server: "local",
            tools: [],
            nextCursor: "private-cursor",
          },
        },
        "partial",
        "partial",
        null,
      ],
      [
        {
          probeStdio: true,
          resolveCommand: async () => {
            throw new Error("private-error");
          },
        },
        "failed",
        "unknown",
        null,
      ],
    ] as const) {
      const evidence = await collectMcpEvidence([local], options);
      const report = buildMcpXrayReport({ declarations: [local], ...evidence });
      expect(report.coverage).toBe(coverage);
      expect(report.observations[0]?.status).toBe(status);
      expect(report.estimatedTotalSchemaTokens).toBe(tokens);
      expect(JSON.stringify(report)).not.toContain("private-");
      if (tokens === null)
        expect(renderMcpXrayReport(report)).not.toContain("~0");
    }
  });
  it("does not mistake a timeout or malformed JSON-RPC response for an empty list", async () => {
    for (const [script, status] of [
      ["process.stdin.resume()", "timeout"],
      [
        'process.stdin.on("data", () => {console.log(JSON.stringify({id:1,result:{}})); console.log(JSON.stringify({id:2,result:{}}));})',
        "failed",
      ],
      [
        'process.stdin.on("data", () => {console.log(JSON.stringify({id:1,result:{}})); console.log(JSON.stringify({id:2,result:{tools:[]}}));})',
        "measured",
      ],
    ] as const) {
      const evidence = await collectMcpEvidence(
        [
          {
            source: "codex-project",
            name: "stub",
            transport: "stdio",
            command: process.execPath,
            args: ["-e", script],
          },
        ],
        { probeStdio: true, timeoutMs: status === "timeout" ? 100 : 2000 },
      );
      expect(evidence.observations[0]).toMatchObject({
        status,
        toolCount: status === "measured" ? 0 : null,
      });
    }
  });
  it("does not award savings to unmatched requests or named tools outside the target", async () => {
    await withTempDir("ctxwise-no-savings-", async (projectRoot) => {
      await writeFile(
        join(projectRoot, ".mcp.json"),
        JSON.stringify({ mcpServers: { local } }),
      );
      const tools = analyzeMcpToolsPayload(
        [{ name: "large", description: "x".repeat(1500) }],
        "not_declared",
      );
      const prune = await pruneMcpServers({
        projectRoot,
        tools,
        disableServers: ["not_declared"],
        dryRun: true,
      });
      expect(prune.disabledServers).toEqual([]);
      expect(prune.estimatedSavedTokens).toBeNull();
      expect(renderMcpPruneReport(prune)).not.toContain("savable");
    });
  });
  it("labels unsafe identifiers without echoing paths or credentials in machine or text output", async () => {
    const declarations = [{ ...local, name: "/private/location" }];
    const report = buildMcpXrayReport({
      declarations,
      tools: analyzeMcpToolsPayload(
        [{ name: "https://private-url" }],
        declarations[0]!.name,
      ),
    });
    expect(JSON.stringify(report) + renderMcpXrayReport(report)).not.toContain(
      "private",
    );
  });
});

describe("Codex and JSON wrapper previews", () => {
  it("preserves existing Codex environment variable names without values", () => {
    const snippet = generateMcpDietWrapperSnippet([
      {
        name: "docs",
        source: "codex-project",
        transport: "stdio",
        command: "node",
        args: ["dist/server.mjs"],
        envVars: ["ABC_KEY"],
        env: { ABC_KEY: "unsafe-value", FOO: "another-value" },
      },
    ]);
    expect(parseToml(snippet.toml)).toMatchObject({
      mcp_servers: { docs: { env_vars: ["ABC_KEY", "FOO"] } },
    });
    expect(JSON.stringify(snippet)).not.toMatch(/unsafe-value|another-value/);
  });
  it("renders valid native TOML with env_vars and no literal credentials", () => {
    const result = generateMcpDietWrapperSnippet([
      {
        ...local,
        name: "docs.tools",
        command: "npx",
        args: ["-y", "@org/docs@1.2.3"],
        env: { API_KEY: "private-env" },
      },
      local,
      remote,
      {
        ...local,
        name: "leak",
        command: "node",
        args: ["dist/main.js", "https://private-url"],
      },
    ]);
    expect(result.wrappedServers).toEqual(["docs.tools"]);
    expect(result.skippedServers).toContainEqual({
      name: "local",
      reason: "unsafe-config",
    });
    expect(JSON.stringify(result)).not.toMatch(
      /private-env|private-arg|private-url/,
    );
    expect(parseToml(result.toml)).toMatchObject({
      mcp_servers: { "docs.tools": { command: "npx", env_vars: ["API_KEY"] } },
    });
    expect(result.toml).toContain("@framy2/mcp-diet@0.3.1");
    expect(result.mcpServers["docs.tools"]?.env).toEqual({
      API_KEY: "${API_KEY}",
    });
  });
});
