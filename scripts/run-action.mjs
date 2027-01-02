// The action compiles its own checkout in RUNNER_TEMP. Only data is read from the workspace.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const env = process.env;
const cli = resolve(process.argv[2]);
const empty = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), "ctxwise-home-"));
const lines = ["## CtxWise context review", ""];
const input = (name, fallback = "") =>
  env["CTXWISE_" + name]?.trim() || fallback;
const flag = (name, fallback = false) => {
  const value = input(name, String(fallback));
  if (value !== "true" && value !== "false")
    throw new Error("Expected true or false for " + name);
  return value === "true";
};
const count = (n) =>
  Number.isSafeInteger(n) && n >= 0 ? n.toLocaleString("en-US") : "unknown";
const policy =
  input("BUDGET_POLICY") ||
  (existsSync("./ctxwise.budget.yaml") ? "./ctxwise.budget.yaml" : "");
const limit = input("MAX_KNOWN_TOKENS", "4000");
const lock = input("DRIFT_LOCKFILE");
const driftPolicy = input("DRIFT_POLICY");
const base = input("IMPACT_BASE");
const sarif = input("SARIF_FILE");
const failImpact = flag("FAIL_ON_REGRESSION");

// Run each requested check exactly once. Never expose raw JSON or diagnostic payloads.
function check(name, args, summarize) {
  const markdown = name === "impact";
  const result = spawnSync(
    process.execPath,
    [cli, name, ...args, markdown ? "--markdown" : "--json"],
    {
      env: {
        ...env,
        CODEX_HOME: join(empty, "codex"),
        CLAUDE_CONFIG_DIR: join(empty, "claude"),
      },
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      timeout: 90_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const failed = result.status !== 0;
  if (failed) process.exitCode = 1;
  let detail;
  try {
    if (
      result.error ||
      !result.stdout.trim() ||
      (markdown && ![0, 2].includes(result.status))
    )
      throw new Error();
    detail = markdown
      ? result.stdout.trim()
      : summarize(JSON.parse(result.stdout));
    if (!detail) throw new Error();
  } catch {
    detail =
      "report unavailable. Run the same command locally to inspect the error.";
    process.exitCode = 1;
  }
  lines.push(
    "**" +
      name +
      "** · " +
      (failed || detail.startsWith("report unavailable") ? "failed" : "passed"),
    "",
    detail,
    "",
  );
}

check(
  "shield",
  [
    ...(flag("FAIL_ON_SECRETS", true) ? ["--fail-on-risk"] : []),
    ...(sarif ? ["--sarif", sarif] : []),
  ],
  ({ summary: s }) =>
    [
      count(s.critical ?? 0) + " critical",
      count(s.high ?? 0) + " high",
      count(s.medium ?? 0) + " medium",
      count(s.low ?? 0) + " low",
    ].join(" · "),
);
if (flag("CHECK_AGENT_PARITY", true)) {
  check("agents", ["--fail-on-divergence"], (report) => {
    const rows = [
      "| Agent | Files | Estimated startup tokens |",
      "| --- | ---: | ---: |",
    ];
    for (const [id, title] of [
      ["codex", "Codex"],
      ["claude", "Claude Code"],
      ["cursor", "Cursor"],
    ]) {
      const item = report.agents[id];
      if (item)
        rows.push(
          "| " +
            title +
            " | " +
            count(item.files) +
            " | " +
            count(item.estimatedStartupTokens) +
            " |",
        );
    }
    const status = ["synced", "diverged", "single-agent", "missing"].includes(
      report.parityStatus,
    )
      ? report.parityStatus
      : "unknown";
    return ["Guidance parity · " + status, "", ...rows].join("\n");
  });
} else lines.push("Agent parity skipped.", "");
if (policy || limit !== "0") {
  check(
    "budget",
    [
      ...(policy ? ["--policy", policy] : ["--max-known-tokens", limit]),
      "--fail-on-exceed",
    ],
    (r) => {
      const status = [
        "within-budget",
        "over-budget",
        "unknown",
        "incomplete",
      ].includes(r.status)
        ? r.status
        : "unknown";
      const max = r.limits?.maxKnownTokens;
      const unknown = r.unknownSurfaces?.total;
      return (
        status +
        " · " +
        count(r.estimatedKnownStartupTokens) +
        " estimated known tokens" +
        (max !== undefined ? " / " + count(max) : "") +
        (unknown === undefined || unknown === 0
          ? ""
          : " · unmeasured sources: " + count(unknown))
      );
    },
  );
} else lines.push("Budget skipped.", "");
if (lock) {
  check(
    "drift",
    [
      lock,
      "--fail-on-drift",
      ...(driftPolicy ? ["--policy", driftPolicy] : []),
    ],
    (r) => {
      const s = r.summary;
      const policyStatus = r.policy
        ? r.policy.blocking
          ? "blocked"
          : r.policy.status === "warn"
            ? "warning"
            : "allowed"
        : "no policy";
      return (
        count(s.total) +
        " changes (+" +
        count(s.added) +
        " / −" +
        count(s.removed) +
        " / ~" +
        count(s.changed) +
        ") · " +
        policyStatus
      );
    },
  );
} else if (driftPolicy) {
  lines.push("Drift policy requires drift-lockfile.", "");
  process.exitCode = 1;
}
if (base) {
  check("impact", [
    "--base",
    base,
    "--head",
    input("IMPACT_HEAD", "HEAD"),
    "--max-bytes",
    input("IMPACT_MAX_BYTES", "32768"),
    ...input("IMPACT_FALLBACKS")
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter(Boolean)
      .flatMap((name) => ["--fallback", name]),
    ...(failImpact ? ["--fail-on-regression"] : []),
  ]);
} else if (failImpact) {
  lines.push("fail-on-regression requires impact-base.", "");
  process.exitCode = 1;
}
lines.push(
  "Local estimates exclude unmeasured runtime context. [CtxWise](https://github.com/FramY2/ctxwise)",
  "",
);
// The workflow owns the destination. Never open a path from the environment.
process.stdout.write(lines.join("\n"));
if (process.exitCode)
  process.stderr.write(
    "CtxWise checks failed. See the job summary. For impact, fetch both Git revisions.\n",
  );
