import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { withTempDir } from "../support/temp.js";

const runner = fileURLToPath(
  new URL("../../scripts/run-action.mjs", import.meta.url),
);
const exec = promisify(execFile);

async function fixture(root: string, options: Record<string, string>) {
  const script = join(root, "fake.mjs");
  const calls = join(root, "calls");
  const summary = join(root, "unused-summary");
  await writeFile(summary, "do not replace or append");
  await writeFile(
    script,
    `
    import {appendFileSync} from "node:fs";
    const args=process.argv.slice(2);
    appendFileSync("calls", JSON.stringify(args)+"\\n");
    if(process.env.BAD_REPORT===args[0]){ console.log("invalid payload SHOULD_NOT_BE_LOGGED"); process.exit(1) }
    const reports={
      shield:{summary:{total:1,high:1}},
      budget:{status:"within-budget",estimatedKnownStartupTokens:120,limits:{maxKnownTokens:4000},unknownSurfaces:{total:3}},
      agents:{parityStatus:"synced",agents:{codex:{files:1,estimatedStartupTokens:120}}},
      drift:{status:"clean",summary:{total:0}},
    };
    if(args[0]==="impact"){console.log("## Impact from fixture");}
    else console.log(JSON.stringify(reports[args[0]]));
    if(args.includes("--fail-on-risk"))process.exitCode=2;
    if(args.includes("--fail-on-regression"))process.exitCode=2;
  `,
  );
  const result = await exec(process.execPath, [runner, script], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: summary,
      RUNNER_TEMP: root,
      ...options,
    },
  }).then(
    ({ stdout }) => ({ code: 0, stdout, stderr: "" }),
    ({ code, stdout, stderr }) => ({ code, stdout, stderr }),
  );
  expect(await readFile(summary, "utf8")).toBe("do not replace or append");
  return {
    ...result,
    summary: result.stdout,
    calls: (await readFile(calls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]),
  };
}
describe("Composite action", { timeout: 20_000 }, () => {
  it("uses the action's pinned checkout, isolated dependencies, and no unversioned CLI", async () => {
    const action = await readFile(
      new URL("../../action.yml", import.meta.url),
      "utf8",
    );
    const steps = parse(action).runs.steps;
    const run = steps
      .map((step: { run?: string }) => step.run ?? "")
      .join("\n");
    expect(run).not.toContain("npx");
    expect(run).toContain("npm ci --ignore-scripts");
    expect(run).toContain("GITHUB_ACTION_PATH");
    expect(run).toContain("run-action.mjs");
    expect(run).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(run).not.toContain("${{ inputs.");
  });
  it("emits a single summary for the runner to append even when a check fails", async () => {
    await withTempDir("ctxwise-action-", async (root) => {
      const r = await fixture(root, {
        CTXWISE_DRIFT_LOCKFILE: "base file.json",
        CTXWISE_DRIFT_POLICY: "policy.yaml",
        CTXWISE_IMPACT_BASE: "main",
        CTXWISE_IMPACT_HEAD: "HEAD",
        CTXWISE_IMPACT_FALLBACKS: "TEAM.md\r\n\nLOCAL GUIDE.md",
        CTXWISE_FAIL_ON_REGRESSION: "true",
      });
      expect(r.code).toBe(1);
      expect(r.calls.map((args) => args[0])).toEqual([
        "shield",
        "agents",
        "budget",
        "drift",
        "impact",
      ]);
      expect(r.calls[3]).toContain("base file.json");
      expect(r.calls[4]).toContain("--fail-on-regression");
      expect(r.calls[4]?.slice(-6)).toEqual([
        "--fallback",
        "TEAM.md",
        "--fallback",
        "LOCAL GUIDE.md",
        "--fail-on-regression",
        "--markdown",
      ]);
      expect(r.summary).toContain("Impact from fixture");
      expect(r.summary).toContain("120");
      expect(r.summary).toContain("unmeasured sources: 3");
      expect(r.summary).toContain("1 high");
    });
  });
  it("distinguishes skipped checks from a malformed report and keeps raw output private", async () => {
    await withTempDir("ctxwise-action-", async (root) => {
      const r = await fixture(root, {
        CTXWISE_MAX_KNOWN_TOKENS: "0",
        CTXWISE_CHECK_AGENT_PARITY: "false",
        BAD_REPORT: "shield",
      });
      expect(r.calls).toHaveLength(1);
      expect(r.code).toBe(1);
      expect(r.summary).toContain("unavailable");
      expect(r.summary).toContain("skipped");
      expect(r.summary + r.stdout + r.stderr).not.toContain(
        "SHOULD_NOT_BE_LOGGED",
      );
    });
  });
  it("allows report-only scans and honors an automatically discovered budget", async () => {
    await withTempDir("ctxwise-action-", async (root) => {
      await writeFile(join(root, "ctxwise.budget.yaml"), "version: 1");
      const r = await fixture(root, {
        CTXWISE_FAIL_ON_SECRETS: "false",
        CTXWISE_MAX_KNOWN_TOKENS: "0",
        CTXWISE_IMPACT_BASE: "main",
      });
      expect(r.code).toBe(0);
      expect(r.calls[2]).toContain("--policy");
      expect(r.calls[3]).not.toContain("--fail-on-regression");
      expect(r.summary).toContain("1 high");
    });
  });
});
