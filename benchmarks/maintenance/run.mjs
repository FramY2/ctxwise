import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tasks = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8"));
const conditions = ["baseline", "focused"];
const sha = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const runs = [];
for (let repeat = 1; repeat <= 3; repeat++) {
  for (const [i, task] of tasks.entries()) {
    const pair = `${task.id}/${repeat}`;
    const order = (i + repeat) % 2 ? conditions : [...conditions].reverse();
    for (const condition of order)
      runs.push({ id: `${pair}/${condition}`, pair, condition });
  }
}
const plan = {
  protocol: 1,
  requestedModel: "gpt-6.3-astra",
  effort: "medium",
  maxTokens: 120000,
  maxElapsedMs: 600000,
  catalog: Array.from({ length: 24 }, (_, i) => {
    const name = `fixture-archive-${String(i + 1).padStart(2, "0")}`;
    return {
      path: `skills/${name}/SKILL.md`,
      content: `---\nname: ${name}\ndescription: Index archived exhibition inventory for gallery ${i + 1} only when explicitly requested.\n---\nNo actions are required for this fixture.\n`,
    };
  }),
  conditions: {
    baseline: "All 24 inert fixture skills enabled",
    focused: "All 24 inert fixture skills disabled",
  },
  instructions:
    "Add regression tests first, then implement the requested change. Run the relevant local tests. Do not fetch history, use network services, change external state or invoke models.",
  tasks,
  runs,
};
const planSha256 = sha(plan);
const template = {
  planSha256,
  environment: {
    nodeVersion: null,
    codexVersion: null,
    baselineSha256: null,
    focusedSha256: null,
  },
  observations: runs.map(({ id }) => ({
    id,
    status: "pending",
    inputTokens: null,
    cachedInputTokens: null,
    outputTokens: null,
    elapsedMs: null,
  })),
};

function check(valid) {
  if (!valid) throw new Error("invalid");
}

// Inspect pinned objects only. Never check out a historical tree or run its scripts.
function preflight(parent) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  );
  const evidence = [];
  for (const task of tasks) {
    check(["ctxwise", "agent-wire-tap"].includes(task.repo));
    check(
      [task.base, task.reference].every((ref) => /^[0-9a-f]{40}$/.test(ref)),
    );
    check(
      [task.source, task.test].every(
        (path) => /^[\w./-]+$/.test(path) && !path.includes(".."),
      ),
    );
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "--no-pager",
          "--no-replace-objects",
          "-c",
          "core.fsmonitor=false",
          "-C",
          join(parent, task.repo),
          ...args,
        ],
        {
          cwd: dirname(process.execPath),
          windowsHide: true,
          encoding: "utf8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_OPTIONAL_LOCKS: "0",
            GIT_NO_LAZY_FETCH: "1",
            GIT_ALLOW_PROTOCOL: "",
            GIT_TERMINAL_PROMPT: "0",
          },
        },
      );
    const blob = (ref, path) => git("cat-file", "blob", `${ref}:${path}`);
    const commit = git("cat-file", "commit", task.reference);
    check(commit.split("\n\n")[0].split("\n").includes(`parent ${task.base}`));
    if (task.before === null)
      check(!git("ls-tree", task.base, "--", task.source));
    else {
      const source = blob(task.base, task.source);
      check(source.includes(task.before) && !source.includes(task.after));
    }
    check(blob(task.reference, task.source).includes(task.after));
    const test = blob(task.reference, task.test);
    check(task.selectors.every((selector) => test.includes(selector)));
    const testBlob = git(
      "rev-parse",
      "--verify",
      `${task.reference}:${task.test}`,
    ).trim();
    evidence.push({
      task: task.id,
      repo: task.repo,
      base: task.base,
      reference: task.reference,
      testBlob,
    });
  }
  check(tasks.length === 6 && new Set(tasks.map((t) => t.id)).size === 6);
  check(tasks.filter((t) => t.repo === "ctxwise").length === 3);
  return {
    planSha256,
    taskFactsVerified: evidence.length,
    plannedRuns: runs.length,
    modelCalls: 0,
    evidence,
  };
}

function shape(value, expected) {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(
    Object.keys(value).sort().join("\0") ===
      Object.keys(expected).sort().join("\0"),
  );
}

function validate(sheet) {
  shape(sheet, template);
  check(sheet.planSha256 === planSha256);
  shape(sheet.environment, template.environment);
  const { nodeVersion, codexVersion, baselineSha256, focusedSha256 } =
    sheet.environment;
  for (const version of [nodeVersion, codexVersion])
    check(
      typeof version === "string" &&
        /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version),
    );
  for (const hash of [baselineSha256, focusedSha256])
    check(typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash));
  check(baselineSha256 !== focusedSha256);
  check(
    Array.isArray(sheet.observations) &&
      sheet.observations.length === runs.length,
  );
  return sheet.observations.map((row, i) => {
    shape(row, template.observations[i]);
    check(
      row.id === runs[i].id &&
        ["pending", "pass", "fail", "timeout", "error", "budget"].includes(
          row.status,
        ),
    );
    const metrics = [
      row.inputTokens,
      row.cachedInputTokens,
      row.outputTokens,
      row.elapsedMs,
    ];
    check(
      metrics.every(
        (n) => n === null || (Number.isSafeInteger(n) && n >= 0 && n <= 1e10),
      ),
    );
    check(
      row.cachedInputTokens === null ||
        (row.inputTokens !== null && row.cachedInputTokens <= row.inputTokens),
    );
    check(row.status !== "pending" || metrics.every((n) => n === null));
    const tokens =
      row.inputTokens === null || row.outputTokens === null
        ? null
        : row.inputTokens + row.outputTokens;
    const overBudget =
      row.status === "budget" ||
      tokens > plan.maxTokens ||
      row.elapsedMs > plan.maxElapsedMs;
    const verified = tokens > 0 && row.elapsedMs > 0;
    return {
      ...row,
      tokens,
      overBudget,
      pass: row.status === "pass" && !overBudget && verified,
    };
  });
}

function sum(rows, key) {
  return rows.length && rows.every((r) => r[key] !== null)
    ? rows.reduce((total, row) => total + row[key], 0)
    : null;
}

function summarize(rows) {
  const attempts = rows.filter((row) => row.status !== "pending");
  const passes = attempts.filter((row) => row.pass).length;
  const totalTokens = sum(attempts, "tokens");
  return {
    attempts: attempts.length,
    passes,
    failures: attempts.length - passes,
    overBudget: attempts.filter((row) => row.overBudget).length,
    unverified: attempts.filter(
      (row) => row.status === "pass" && !row.pass && !row.overBudget,
    ).length,
    totalTokens,
    cachedInputTokens: sum(attempts, "cachedInputTokens"),
    tokensPerPass: passes && totalTokens !== null ? totalTokens / passes : null,
    elapsedMs: sum(attempts, "elapsedMs"),
  };
}

const reduction = (base, focused) => (100 * (base - focused)) / base;
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    (sorted[Math.floor((sorted.length - 1) / 2)] +
      sorted[Math.floor(sorted.length / 2)]) /
    2
  );
}

async function readObservations() {
  check(!process.stdin.isTTY);
  const input = Buffer.alloc(128 * 1024);
  let size = 0;
  for await (const chunk of process.stdin) {
    check(chunk.length <= input.length - size);
    size += chunk.copy(input, size);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return JSON.parse(decoder.decode(input.subarray(0, size)));
}

function score(sheet) {
  const rows = validate(sheet);
  const arm = (condition) =>
    rows.filter((_, i) => runs[i].condition === condition);
  const left = arm("baseline");
  const right = arm("focused");
  const baseline = summarize(left);
  const focused = summarize(right);
  const pairs = left.map((a, i) => {
    const b = right[i];
    const comparable = a.pass && b.pass;
    return {
      pair: runs[i * 2].pair,
      baselineStatus: a.status,
      focusedStatus: b.status,
      baselinePass: a.pass,
      focusedPass: b.pass,
      tokenReductionPercent: comparable ? reduction(a.tokens, b.tokens) : null,
      timeReductionPercent: comparable
        ? reduction(a.elapsedMs, b.elapsedMs)
        : null,
    };
  });
  const comparablePairs = pairs.filter(
    (pair) => pair.tokenReductionPercent !== null,
  ).length;
  const completed = baseline.attempts + focused.attempts;
  return {
    source: "supplied observations, not independently attested",
    planSha256,
    observationsSha256: sha(sheet),
    environment: sheet.environment,
    completed,
    pending: rows.length - completed,
    comparablePairs,
    baseline,
    focused,
    paired:
      comparablePairs === pairs.length
        ? {
            tokenReductionPercent: reduction(
              baseline.totalTokens,
              focused.totalTokens,
            ),
            medianTokenReductionPercent: median(
              pairs.map((pair) => pair.tokenReductionPercent),
            ),
            timeReductionPercent: reduction(
              baseline.elapsedMs,
              focused.elapsedMs,
            ),
          }
        : null,
    pairs,
  };
}

const [action, argument, ...extra] = process.argv.slice(2);
try {
  check(!extra.length);
  let result;
  if (action === "preflight")
    result = preflight(resolve(argument ?? join(here, "../../..")));
  else if (action === "plan" && !argument) result = { ...plan, planSha256 };
  else if (action === "template" && !argument) result = template;
  else if (action === "score" && argument === undefined)
    result = score(await readObservations());
  else check(false);
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch {
  process.stderr.write(
    action === "preflight"
      ? "Maintenance preflight failed. Check both local histories, pinned commits and task facts.\n"
      : "Invalid maintenance command or observations. Pipe up to 128 KiB of UTF-8 JSON to score on stdin. See benchmarks/maintenance/README.md.\n",
  );
  process.exitCode = 1;
}
