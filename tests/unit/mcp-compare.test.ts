import { describe, expect, it } from "vitest";
import {
  compareMcpManifests,
  renderMcpManifestComparison,
} from "../../src/mcp-compare.js";

describe("offline MCP manifest comparison", () => {
  it("fails for a disappearing rare tool even as the schema estimate shrinks", () => {
    const report = compareMcpManifests(
      {
        jsonrpc: "2.0",
        id: 2,
        result: {
          tools: [
            { name: "search" },
            { name: "restore", description: "private-data".repeat(200) },
          ],
        },
      },
      [{ name: "search" }, { name: "list" }],
      ["restore", "search"],
    );
    expect(report).toMatchObject({
      passed: false,
      missingRequired: ["restore"],
      removed: ["restore"],
      added: ["list"],
      before: { toolCount: 2 },
      after: { toolCount: 2 },
    });
    expect(report.estimatedTokenDelta).toBeLessThan(0);
    expect(renderMcpManifestComparison(report)).toContain("restore");
    expect(JSON.stringify(report)).not.toContain("private-data");
  });

  it("distinguishes servers and rejects ambiguous requirements", () => {
    const before = {
      servers: {
        a: { tools: [{ name: "help" }] },
        b: { tools: [{ name: "help" }] },
      },
    };
    const after = {
      servers: { a: { tools: [] }, b: { tools: [{ name: "help" }] } },
    };
    expect(compareMcpManifests(before, after, ["a/help"])).toMatchObject({
      passed: false,
      removed: ["a/help"],
    });
    expect(compareMcpManifests(before, after, ["b/help"]).passed).toBe(true);
    expect(() => compareMcpManifests(before, after, ["help"])).toThrow(
      /ambiguous/i,
    );
    expect(compareMcpManifests([], [])).toMatchObject({
      passed: true,
      estimatedTokenDelta: 0,
    });
  });

  it("can qualify scoped tools on both plain and scoped servers", () => {
    const tools = [{ name: "@team/restore" }];
    const before = { servers: { a: { tools }, "@org/b": { tools } } };
    const after = { servers: { "@org/b": { tools } } };
    expect(() => compareMcpManifests(before, after, ["@team/restore"])).toThrow(
      /ambiguous/i,
    );
    expect(
      compareMcpManifests(before, after, [
        "a/@team/restore",
        "@org/b/@team/restore",
      ]).missingRequired,
    ).toEqual(["a/@team/restore"]);
    expect(() =>
      compareMcpManifests(before, after, ["a/team/restore"]),
    ).toThrow(/invalid/i);
  });

  it.each([
    null,
    {},
    { result: {} },
    { error: { message: "private-data" } },
    { tools: [], nextCursor: "private-data" },
    { tools: [null] },
    { tools: [{}] },
    [{ name: "a" }, { name: "a" }],
    [{ name: "https://private-data" }],
    { servers: { a: { tools: [] }, b: {} } },
  ])("rejects malformed, duplicate or incomplete data", (payload) => {
    expect(() => compareMcpManifests([], payload)).toThrow(/manifest/i);
    expect(() => compareMcpManifests(payload, [])).not.toThrow(/private-data/);
  });
});
