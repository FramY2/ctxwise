// The default example is fully offline. --sdk reads four pinned public documents.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { strict as assert } from "node:assert";
const { values: flags } = parseArgs({
  options: {
    sdk: { type: "boolean" },
    json: { type: "boolean" },
    source: { type: "boolean" },
  },
});
const { analyzeImpact, analyzeRootGuidance, renderImpactText } = await import(
  flags.source ? "../src/impact.ts" : "../dist/impact.js"
);
const sdk = [
  [
    "66ae98fb1ea0d464126c4f4127d7e9a4d23714cf",
    32384,
    "884586c14e7ef78396aecd0c0a3494028ffb3c533e243e7f8033e51e6e3915d6",
  ],
  [
    "1816d2e9f93a0d7265094ec3c9c6c312ae5c3aff",
    34566,
    "5905b0b15320fecf4e4df58d8eb5a4dbec46fef6c5d4729a77407ce1af03cbb4",
  ],
  [
    "86bd29878b30062757fdb4f32fb95eb8eccc7e36",
    38241,
    "c46d5dd0de4c982b28866536e29fb7babb431699afa46bf8b8256bb5b81c2aa2",
  ],
  [
    "343057881d3cb7d450ff1415d70c11ef0482e999",
    16627,
    "04c67f35d86eb2312f3e18435fb9a5e115e85d7837c10b7c39f57002a8d72b64",
  ],
];
async function fetchFile([revision, size, hash]) {
  const url =
    "https://raw.githubusercontent.com/openai/openai-agents-python/" +
    revision +
    "/AGENTS.md";
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20000),
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok)
    throw new Error(
      "SDK file unavailable for " +
        revision +
        " (HTTP " +
        response.status +
        ").",
    );
  if (!response.body) throw new Error("Missing SDK file body.");
  const content = Buffer.alloc(size);
  let length = 0;
  for await (const chunk of response.body) {
    if (chunk.length > size - length)
      throw new Error("SDK file exceeds pinned size.");
    content.set(chunk, length);
    length += chunk.length;
  }
  assert.equal(length, size);
  if (createHash("sha256").update(content).digest("hex") !== hash)
    throw new Error("SDK file failed its SHA-256 check.");
  return content;
}
if (flags.sdk) {
  const files = await Promise.all(sdk.map(fetchFile));
  const comparisons = [];
  for (const i of [0, 2]) {
    const report = analyzeRootGuidance({
      base: sdk[i][0],
      head: sdk[i + 1][0],
      before: files[i],
      after: files[i + 1],
    });
    const scope = report.scopes[0];
    assert.equal(report.coverage, "complete");
    assert.deepEqual(
      [scope.before.omittedBytes, scope.after.omittedBytes],
      i === 0 ? [0, 1798] : [5473, 0],
    );
    assert.equal(report.hasRegressions, i === 0);
    assert.equal(report.hasFixes, i === 2);
    const doc = (i === 0 ? scope.after : scope.before).documents[0];
    assert.equal(doc.firstOmittedLine, i === 0 ? 296 : 185);
    comparisons.push(report);
  }
  const source = "openai/openai-agents-python";
  if (flags.json)
    console.log(
      JSON.stringify({ source, scope: "AGENTS.md only", comparisons }, null, 2),
    );
  else
    console.log(
      source +
        " · verified replay of root AGENTS.md only\n\n" +
        comparisons.map(renderImpactText).join("\n"),
    );
} else {
  const temp = await mkdtemp(join(tmpdir(), "ctxwise-replay-"));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    GIT_ALLOW_PROTOCOL: "",
  });
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Replay",
        "-c",
        "user.email=replay@example.invalid",
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.hooksPath=empty-hooks",
        ...args,
      ],
      { cwd: temp, env, encoding: "utf8", windowsHide: true },
    ).trim();
  async function snapshot(content, label) {
    await writeFile(join(temp, "AGENTS.md"), content);
    git("add", "--all");
    git("commit", "-qm", label);
    return git("rev-parse", "HEAD");
  }
  try {
    git("init", "-q");
    for (const [name, bytes] of [
      ["billing", 1536],
      ["search", 900],
    ]) {
      const path = join(temp, "services", name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "AGENTS.md"), "b".repeat(bytes));
    }
    const base = await snapshot("a".repeat(30720), "Base");
    const head = await snapshot("a".repeat(31744), "Grow shared instructions");
    const report = await analyzeImpact({ projectRoot: temp, base, head });
    assert.equal(report.summary.regressions, 1);
    assert.equal(
      report.scopes.find((scope) => scope.directory === "services/billing")
        .after.omittedBytes,
      512,
    );
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else
      console.log(
        "Synthetic monorepo · only the root file changed\n\n" +
          renderImpactText(report),
      );
  } finally {
    // Only remove this run's private, uniquely created fixture.
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}
