import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Changing a task, selector, or commit requires a new review before execution.
const reviewed =
  "fa205c394d607dd57c06bc26e1489b87f03c38bf60776c1f17d9cb6a235e9e6c";
const here = dirname(fileURLToPath(import.meta.url));
const parent = resolve(process.argv[2] ?? join(here, "../../.."));
const vitest = fileURLToPath(import.meta.resolve("vitest/package.json"));
const binary = join(dirname(vitest), "vitest.mjs");
const version = (pkg) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(import.meta.resolve(pkg + "/package.json")),
      "utf8",
    ),
  ).version;
const aliases = Object.fromEntries(
  ["vitest", "yaml", "zod"].map((pkg) => [
    pkg,
    fileURLToPath(import.meta.resolve(pkg)).replaceAll("\\", "/"),
  ]),
);
const files = {
  "filtered-ledger": ["src/benchmark-reproduction.ts"],
  "weekly-receipt": ["src/receipt.ts"],
  "spring-preset": [
    "src/presets.ts",
    "tests/support/temp.ts",
    "presets/nextjs-typescript.yaml",
  ],
  "empty-capture": ["src/cli.ts", "src/tap.ts"],
  "mixed-tools": ["src/cli.ts", "src/tap.ts"],
  "prefix-order": [
    "src/cli.ts",
    "src/tap.ts",
    "src/prefix.ts",
    "src/proxy.ts",
    "src/redact.ts",
    "src/usage.ts",
  ],
};

const failures = {
  "filtered-ledger": [
    /scopeBench(?:markTasks|…)|renderBenchmarkRunProgress|renderBenchmarkResumeCommand/,
    "Missing task selection, progress and resume helpers",
  ],
  "weekly-receipt": [/weekly 15%/, "Rendered quota omits the weekly window"],
  "spring-preset": [
    /Unknown preset "spring-boot-java". Available presets: nextjs-typescript/,
    "Unknown spring-boot-java preset while the control preset loads",
  ],
  "empty-capture": [
    /expected .passed. to be .failed./i,
    "Empty wire capture incorrectly passes",
  ],
  "mixed-tools": [/expected 2 to be 6/i, "Only two of six tools are counted"],
  "prefix-order": [
    /checkToolsSorted.*not a function/,
    "Missing checkToolsSorted helper",
  ],
};

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

function isolatedEnv(root) {
  const env = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    TMP: root,
    TEMP: root,
    TMPDIR: root,
    CODEX_HOME: root,
    CI: "1",
    NO_COLOR: "1",
  };
  for (const key of ["PATH", "SystemRoot", "WINDIR", "PATHEXT", "ComSpec"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function measure(root, task, side) {
  const dir = join(root, task.id, side);
  mkdirSync(dir, { recursive: true });
  const env = isolatedEnv(dir);
  function materialize(ref, path) {
    const data = execFileSync(
      "git",
      [
        "--no-pager",
        "--no-replace-objects",
        "-c",
        "core.fsmonitor=false",
        "-C",
        join(parent, task.repo),
        "cat-file",
        "blob",
        `${ref}:${path}`,
      ],
      {
        cwd: dirname(process.execPath),
        windowsHide: true,
        timeout: 10000,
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
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  for (const path of files[task.id]) materialize(task[side], path);
  if (task.id === "spring-preset" && side === "reference")
    materialize(task.reference, task.source);
  materialize(task.reference, task.test);
  writeFileSync(join(dir, "package.json"), '{"type":"module","private":true}');
  writeFileSync(
    join(dir, "vitest.config.mjs"),
    `export default ${JSON.stringify({
      resolve: { alias: aliases },
      cacheDir: join(dir, ".cache"),
      test: { environment: "node" },
    })}`,
  );
  const run = spawnSync(
    process.execPath,
    [
      binary,
      "run",
      task.test,
      "-t",
      task.selectors.join("|"),
      "--no-cache",
      "--reporter=json",
      "--outputFile=run.json",
    ],
    { cwd: dir, env, windowsHide: true, timeout: 30000, encoding: "utf8" },
  );
  const report = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
  const selected = report.testResults
    .flatMap((suite) => suite.assertionResults)
    .filter((result) => ["passed", "failed"].includes(result.status));
  const error = `${task.id} ${side}: unexpected test result`;
  assert(
    selected.length === task.expectedTests &&
      selected.every((result) =>
        task.selectors.some((selector) => result.fullName.includes(selector)),
      ),
    error,
  );
  if (side === "base") {
    assert(
      run.status === 1 && report.numFailedTests === selected.length,
      error,
    );
    for (const test of selected) {
      const message = test.failureMessages.join("\n");
      assert(failures[task.id][0].test(message), error);
    }
  } else {
    assert(
      run.status === 0 &&
        report.success &&
        report.numPassedTests === selected.length,
      error,
    );
  }
  return selected.length;
}

const [major, minor] = process.versions.node.split(".").map(Number);
assert(major > 22 || (major === 22 && minor >= 12), "Node 22.12.0+ required");
const root = mkdtempSync(join(tmpdir(), "ctxwise-gates-"));
try {
  const read = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [join(here, "run.mjs"), ...args], {
        cwd: root,
        env: isolatedEnv(root),
        timeout: 60000,
        windowsHide: true,
        encoding: "utf8",
      }),
    );
  const plan = read("plan");
  assert(
    plan.planSha256 === reviewed,
    "Review the changed plan before calibration",
  );
  const verified = read("preflight", parent);
  assert(verified.planSha256 === reviewed, "Preflight plan mismatch");
  const gates = plan.tasks.map((task, index) => ({
    ...verified.evidence[index],
    baseFailed: measure(root, task, "base"),
    referencePassed: measure(root, task, "reference"),
    failure: failures[task.id][1],
  }));
  console.log(
    JSON.stringify(
      {
        planSha256: reviewed,
        modelCalls: 0,
        runtime: {
          node: process.versions.node,
          platform: process.platform,
          vitest: version("vitest"),
          yaml: version("yaml"),
          zod: version("zod"),
        },
        gates,
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
