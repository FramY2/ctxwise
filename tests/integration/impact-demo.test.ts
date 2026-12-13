import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { describe, it, expect } from "vitest";
import { compareMcpManifests } from "../../src/mcp-compare.js";
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "../..");
describe("published examples", () => {
  it("replays the nested example offline and reports only the affected scope", async () => {
    const runner = resolve(root, "scripts/replay-impact.mjs");
    const { stdout } = await exec(
      process.execPath,
      ["--import", "tsx", runner, "--source", "--json"],
      { cwd: root, timeout: 15_000 },
    );
    const result = JSON.parse(stdout);
    expect(result.summary).toMatchObject({
      scopes: 3,
      regressions: 1,
      unknown: 0,
    });
    expect(
      result.scopes
        .filter((s: { regression: boolean }) => s.regression)
        .map((s: { directory: string }) => s.directory),
    ).toEqual(["services/billing"]);
    expect(
      result.scopes.find(
        (s: { directory: string }) => s.directory === "services/billing",
      ).after.omittedBytes,
    ).toBe(512);
  }, 20000);
  it("protects the recovery tool in the supplied MCP examples", async () => {
    const load = async (name: string) =>
      JSON.parse(
        await readFile(resolve(root, "examples/mcp", name + ".json"), "utf8"),
      );
    const baseline = await load("before");
    expect(
      compareMcpManifests(baseline, await load("without-restore"), ["restore"])
        .passed,
    ).toBe(false);
    expect(
      compareMcpManifests(baseline, await load("after"), ["restore"]).passed,
    ).toBe(true);
  });
});
