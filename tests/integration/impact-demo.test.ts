import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { describe, it, expect } from "vitest";
import { compareMcpManifests } from "../../src/mcp-compare.js";
import { withTempDir } from "../support/temp.js";
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "../..");
describe("published examples", () => {
  it("rejects oversized or modified SDK data before any replay", async () => {
    for (const [extra, expected] of [
      [1, "exceeds pinned size"],
      [0, "SHA-256 check"],
    ] as const) {
      const source = `
        const sizes = [32384, 34566, 38241, 16627];
        globalThis.fetch = async () => new Response(new Uint8Array(sizes.shift() + ${extra}).fill(65));
      `;
      await expect(
        exec(
          process.execPath,
          [
            "--import",
            "tsx",
            "--import",
            "data:text/javascript," + encodeURIComponent(source),
            "scripts/replay-impact.mjs",
            "--source",
            "--sdk",
          ],
          { cwd: root, timeout: 15000 },
        ),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(expected),
        stdout: "",
      });
    }
  }, 20000);
  it("replays the nested example offline and reports only the affected scope", async () => {
    const runner = resolve(root, "scripts/replay-impact.mjs");
    const { stdout } = await exec(
      process.execPath,
      ["--import", "tsx", runner, "--source", "--json"],
      { cwd: root, timeout: 15_000 },
    );
    const result = JSON.parse(stdout);
    await withTempDir("ctxwise-no-checkout-", async (cwd) => {
      const { stdout: demo } = await exec(
        process.execPath,
        [
          resolve(root, "node_modules/tsx/dist/cli.mjs"),
          resolve(root, "src/cli.ts"),
          "demo",
          "--json",
        ],
        { cwd, timeout: 15_000 },
      );
      expect(JSON.parse(demo)).toEqual({
        ...result,
        base: "demo-before",
        head: "demo-after",
      });
      expect(await readdir(cwd)).toEqual([]);
    });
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
