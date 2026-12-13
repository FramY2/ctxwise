import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { withTempDir } from "../support/temp.js";

const script = resolve("benchmarks/maintenance/run.mjs");
function cli(...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

function fixture() {
  const sheet = cli("template");
  sheet.environment = {
    nodeVersion: "22.12.0",
    codexVersion: "1.0.0",
    baselineSha256: "a".repeat(64),
    focusedSha256: "b".repeat(64),
  };
  for (const row of sheet.observations) {
    const baseline = row.id.endsWith("/baseline");
    Object.assign(row, {
      status: "pass",
      inputTokens: baseline ? 90 : 70,
      cachedInputTokens: 25,
      outputTokens: 10,
      elapsedMs: baseline ? 200 : 150,
    });
  }
  return sheet;
}

function scoreInput(input: string | Buffer, ...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, [script, "score", ...args], {
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    }),
  );
}

async function score(sheet: unknown) {
  return scoreInput(JSON.stringify(sheet));
}

it("keeps the recorded historical gates paired with the current plan and exact selected test counts", async () => {
  const plan = cli("plan");
  const report = JSON.parse(
    await readFile(resolve("benchmarks/maintenance/calibration.json"), "utf8"),
  );
  expect(report.planSha256).toBe(plan.planSha256);
  expect(report.modelCalls).toBe(0);
  expect(report.gates).toHaveLength(plan.tasks.length);
  for (const [i, task] of plan.tasks.entries()) {
    expect(report.gates[i]).toMatchObject({
      task: task.id,
      base: task.base,
      reference: task.reference,
      baseFailed: task.expectedTests,
      referencePassed: task.expectedTests,
    });
    expect(report.gates[i].testBlob).toMatch(/^[a-f0-9]{40}$/);
    expect(report.gates[i].failure).toBeTruthy();
  }
});

describe("offline maintenance plan and scoring (synthetic fixtures only)", () => {
  it("accepts UTF-8 stdin up to 128 KiB, including a BOM and Windows line endings", () => {
    const sheet =
      "\uFEFF" +
      JSON.stringify(fixture(), null, 2).replaceAll("\n", "\r\n") +
      "\r\n";
    const limit = 128 * 1024;
    const full = sheet + " ".repeat(limit - Buffer.byteLength(sheet));
    expect(scoreInput(full).completed).toBe(36);
    expect(() => scoreInput(full + " ")).toThrow(/Invalid maintenance/);
    expect(() => scoreInput("")).toThrow(/Invalid maintenance/);
    expect(() => scoreInput(Buffer.from([0xff, 0xfe]))).toThrow(
      /Invalid maintenance/,
    );
  });

  it("refuses even a valid observations file argument and never echoes input", () =>
    withTempDir("maintenance-score-", async (dir) => {
      const path = join(dir, "observations.json");
      const input = JSON.stringify(fixture());
      await writeFile(path, input);
      expect(() => scoreInput(input, path)).toThrow(/Invalid maintenance/);
      expect(() => scoreInput("MUST-NOT-ECHO")).toThrow(
        /^((?!MUST-NOT-ECHO).)*$/s,
      );
    }));

  it("balances the first condition and pins every case to one model and two commits", () => {
    const plan = cli("plan");
    expect(plan).toEqual(cli("plan"));
    expect(plan.requestedModel).toBe("gpt-6.3-astra");
    expect(plan.catalog).toHaveLength(24);
    expect(
      new Set(plan.catalog.map((item: { path: string }) => item.path)).size,
    ).toBe(24);
    expect(plan.runs).toHaveLength(36);
    expect(plan.tasks).toHaveLength(6);
    for (const task of plan.tasks) {
      expect(task.base).toMatch(/^[a-f0-9]{40}$/);
      expect(task.reference).toMatch(/^[a-f0-9]{40}$/);
      expect(
        plan.tasks.filter((item: typeof task) => item.repo === task.repo),
      ).toHaveLength(3);
    }
    const first = plan.runs.filter((_: unknown, i: number) => i % 2 === 0);
    expect(
      first.filter((r: { condition: string }) => r.condition === "focused"),
    ).toHaveLength(9);
    expect(
      cli("template").observations.every(
        (r: { status: string }) => r.status === "pending",
      ),
    ).toBe(true);
  });

  it("uses input plus output once and scores complete matched passes", async () => {
    const result = await score(fixture());
    expect(result.observationsSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result).toMatchObject({
      completed: 36,
      pending: 0,
      comparablePairs: 18,
      baseline: {
        passes: 18,
        totalTokens: 1800,
        tokensPerPass: 100,
        elapsedMs: 3600,
      },
      focused: {
        passes: 18,
        totalTokens: 1440,
        tokensPerPass: 80,
        elapsedMs: 2700,
      },
      paired: {
        tokenReductionPercent: 20,
        medianTokenReductionPercent: 20,
        timeReductionPercent: 25,
      },
    });
  });

  it("charges failures, downgrades over-budget passes, and withholds an overall claim", async () => {
    const sheet = fixture();
    sheet.observations[0].status = "fail";
    sheet.observations[1].elapsedMs = cli("plan").maxElapsedMs + 1;
    sheet.observations[2].inputTokens = cli("plan").maxTokens;
    expect(await score(sheet)).toMatchObject({
      completed: 36,
      comparablePairs: 16,
      paired: null,
      baseline: { passes: 17, totalTokens: 1800, failures: 1 },
      focused: { passes: 16, failures: 2, overBudget: 2 },
    });
  });

  it("keeps unavailable metrics unknown and pending rows out of attempted counts", async () => {
    const sheet = fixture();
    sheet.observations[0] = cli("template").observations[0];
    Object.assign(sheet.observations[1], {
      status: "error",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
    });
    const result = await score(sheet);
    expect(result.pairs[0]).toMatchObject({
      baselineStatus: "pending",
      focusedStatus: "error",
      tokenReductionPercent: null,
    });
    expect(result).toMatchObject({
      completed: 35,
      pending: 1,
      paired: null,
      baseline: { attempts: 17 },
      focused: { totalTokens: null, tokensPerPass: null, failures: 1 },
    });
  });

  it("reports losses and withholds paired savings for an unverified pass", async () => {
    const sheet = fixture();
    for (const row of sheet.observations) {
      if (row.id.endsWith("/focused")) row.inputTokens = 110;
    }
    expect((await score(sheet)).paired.tokenReductionPercent).toBe(-20);
    sheet.observations[0].elapsedMs = null;
    expect(await score(sheet)).toMatchObject({
      paired: null,
      baseline: { unverified: 1, elapsedMs: null },
    });
  });

  it("rejects duplicated, missing, unbound, unredacted, and impossible observations", async () => {
    for (const change of [
      (s: ReturnType<typeof fixture>) => s.observations.pop(),
      (s: ReturnType<typeof fixture>) => {
        s.observations[1] = s.observations[0];
      },
      (s: ReturnType<typeof fixture>) => {
        s.planSha256 = "c".repeat(64);
      },
      (s: ReturnType<typeof fixture>) => {
        s.observations[0].prompt = "MUST-NOT-ECHO";
      },
      (s: ReturnType<typeof fixture>) => {
        s.observations[0].cachedInputTokens = 500;
      },
      (s: ReturnType<typeof fixture>) => {
        s.observations[0].status = "pending";
      },
      (s: ReturnType<typeof fixture>) => {
        s.environment.focusedSha256 = s.environment.baselineSha256;
      },
    ]) {
      const sheet = fixture();
      change(sheet);
      await expect(score(sheet)).rejects.toThrow(/Invalid maintenance/);
    }
  });
});
