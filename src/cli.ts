#!/usr/bin/env node

import { spawn } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { constants, existsSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

import { Command, InvalidArgumentError, Option } from "commander";
import pc from "picocolors";

import {
  auditMultiAgentSurface,
  renderMultiAgentReport,
  syncAgentGuidance,
  type SupportedAgentId,
} from "./agents.js";
import {
  queryAccountSnapshot,
  renderAccountSnapshot,
  type AccountSnapshot,
} from "./app-server.js";
import { buildAuditSnapshot, renderAuditSnapshot } from "./audit-summary.js";
import { auditCodexSurface, resolveAuditPath } from "./audit.js";
import {
  evaluateContextBudget,
  parseContextBudgetPolicy,
  renderContextBudget,
} from "./budget.js";
import {
  BUDGET_AGENTS,
  combineBudgetSnapshots,
  DEFAULT_BUDGET_POLICY_FILE,
  relativeDisplayPath,
  renderBudgetBreakdown,
  type BudgetAgentBreakdown,
  type BudgetAgentSelection,
} from "./budget-agents.js";
import { loadPriceCatalog } from "./catalog.js";
import { resolveCodexInvocation } from "./codex-command.js";
import { localHomePath } from "./codex-home.js";
import { localExecutable } from "./local-executable.js";
import { renderCodexDoctorReport, runCodexDoctor } from "./codex-doctor.js";
import { renderContextMap } from "./context-map.js";
import {
  compareCapabilityLocks,
  parseCapabilityLock,
  type CapabilityDriftChange,
} from "./drift.js";
import {
  evaluateDriftPolicy,
  parseDriftPolicy,
  renderDriftPolicyReport,
} from "./drift-policy.js";
import { parseExecJsonl } from "./events.js";
import {
  analyzeImpact,
  demoImpact,
  renderImpactMarkdown,
  renderImpactText,
} from "./impact.js";
import { buildCapabilityLock } from "./lockfile.js";
import {
  compareMcpManifests,
  renderMcpManifestComparison,
} from "./mcp-compare.js";
import {
  buildMcpXrayReport,
  collectMcpEvidence,
  discoverMcpDeclarations,
  generateMcpDietWrapperSnippet,
  pruneMcpServers,
  renderMcpPruneReport,
  renderMcpXrayReport,
} from "./mcp-xray.js";
import { applyPresetToProject, listBuiltInPresets } from "./presets.js";
import { compileProfilesFromFile, installProfile } from "./profile.js";
import { resolveProjectScope } from "./guidance.js";
import { calculateReceipt, renderReceipt, type AuthMode } from "./receipt.js";
import { inspectPromptInput, runCodex } from "./runner.js";
import {
  buildShieldSarif,
  renderShieldReport,
  runContextShield,
} from "./shield.js";
import { CTXWISE_VERSION } from "./version.js";
import { analyzePromptInput } from "./xray.js";

// A reader such as head or Select-Object -First can close a successful pipe.
// Keep the command's own exit code and surface all other output errors.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
});

const program = new Command();
program
  .name("ctxwise")
  .description(
    "Review agent instructions, MCP tools and context budgets locally",
  )
  .version(CTXWISE_VERSION);

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function codexHome(value?: string): string {
  return localHomePath(
    value ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  );
}

function claudeHome(value?: string): string {
  try {
    return localHomePath(
      value ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    );
  } catch {
    throw new Error(
      "Claude home must be a local directory with an unambiguous path.",
    );
  }
}

async function commandProjectScope(
  home: string,
  project?: string,
  cwd?: string,
) {
  const base = {
    codexHome: home,
    workingDirectory: resolve(cwd ?? process.cwd()),
  };
  return resolveProjectScope(
    project ? { ...base, explicitProjectRoot: resolve(project) } : base,
  );
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printWarnings(warnings: string[]): void {
  for (const warning of warnings) {
    process.stderr.write(`${pc.yellow("warning:")} ${warning}\n`);
  }
}

function positiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 100) {
    throw new InvalidArgumentError("Use a positive integer up to 100.");
  }
  return parsed;
}

function byteBudget(value: string): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError("Use a non-negative whole number of bytes.");
  }
  return Number(value);
}

async function readManifest(file: string): Promise<unknown> {
  try {
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error();
      // Check and read the same open file. Bound growth to one extra byte.
      const buf = Buffer.alloc(info.size + 1);
      let n = 0;
      while (n < buf.length) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, n);
        if (!bytesRead) break;
        n += bytesRead;
      }
      const content = buf.subarray(0, n);
      if (n !== info.size || !isUtf8(content)) throw new Error();
      return JSON.parse(content.toString("utf8")) as unknown;
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error(
      "Cannot read MCP manifest. Use a valid JSON file up to 16 MiB.",
    );
  }
}

function positiveTokenLimit(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 100_000_000) {
    throw new InvalidArgumentError(
      "Use a positive whole-token limit up to 100,000,000.",
    );
  }
  return parsed;
}

function renderDriftChange(change: CapabilityDriftChange): string {
  const marker =
    change.change === "added" ? "+" : change.change === "removed" ? "-" : "~";
  const before = change.before?.bytes;
  const after = change.after?.bytes;
  const size =
    before !== undefined && after !== undefined
      ? ` (${before.toLocaleString("en-US")} -> ${after.toLocaleString("en-US")} bytes)`
      : ` (${(after ?? before ?? 0).toLocaleString("en-US")} bytes)`;
  return `${marker} ${change.scope}/${change.path}${size}`;
}

program
  .command("run")
  .description("Run `codex exec --json` and optionally append a local receipt")
  .argument("<prompt...>", "Prompt passed to Codex")
  .option(
    "--model <model>",
    "Model used for the run and dated receipt pricing; omit to preserve Codex config",
  )
  .option("--profile <name>", "Native Codex profile")
  .option("--receipt", "Append the local receipt after the final answer", false)
  .option(
    "--prompt-xray",
    "Estimate the model-visible prompt before the turn without calling a model",
    false,
  )
  .option(
    "--api-equivalent",
    "Show subscription API equivalent as a comparison, never a charge",
    false,
  )
  .option("--pricing <file>", "Override the bundled dated price catalog")
  .option("--codex-command <path>", "Codex executable", "codex")
  .option(
    "--codex-prefix-arg <arg>",
    "Argument placed before the Codex subcommand; repeatable for adapters/tests",
    collect,
    [],
  )
  .action(async (prompt: string[], options) => {
    const invocation = await resolveCodexInvocation(options.codexCommand);
    const commandPrefixArgs = [
      ...invocation.prefixArgs,
      ...options.codexPrefixArg,
    ];
    const promptText = prompt.join(" ");
    let promptEstimate: { tokens: number; provenance: "estimated" } | null =
      null;
    if (options.receipt && options.promptXray) {
      try {
        const report = await inspectPromptInput({
          command: invocation.command,
          commandPrefixArgs,
          cwd: process.cwd(),
          model: options.model,
          profile: options.profile,
          prompt: promptText,
        });
        promptEstimate = {
          tokens: report.estimatedTokens,
          provenance: "estimated",
        };
      } catch (error) {
        process.stderr.write(
          `${pc.yellow("warning:")} prompt X-Ray unavailable: ${(error as Error).message}\n`,
        );
      }
    }
    const result = await runCodex({
      command: invocation.command,
      commandPrefixArgs,
      cwd: process.cwd(),
      model: options.model,
      profile: options.profile,
      prompt: promptText,
    });
    for (const message of result.messages) process.stdout.write(`${message}\n`);
    printWarnings(result.warnings);
    if (!options.receipt) return;
    if (!result.usage) {
      process.stdout.write("CtxWise receipt · token usage unknown\n");
      return;
    }
    let account: AccountSnapshot = {
      authMode: "unknown" as AuthMode,
      planType: null,
      quota: null,
    };
    try {
      account = await queryAccountSnapshot({
        command: invocation.command,
        commandPrefixArgs,
      });
    } catch (error) {
      process.stderr.write(
        `${pc.yellow("warning:")} quota unavailable: ${(error as Error).message}\n`,
      );
    }
    const catalog = await loadPriceCatalog(options.pricing);
    const receipt = calculateReceipt({
      authMode: account.authMode,
      catalog,
      includeApiEquivalent: options.apiEquivalent,
      model: options.model ?? "unknown",
      planType: account.planType,
      promptEstimate,
      quota: account.quota,
      usage: result.usage,
    });
    process.stdout.write(`${renderReceipt(receipt)}\n`);
    printWarnings(receipt.warnings);
  });

program
  .command("receipt")
  .description("Render a receipt from a saved `codex exec --json` stream")
  .argument("<jsonl>", "JSONL file")
  .addOption(
    new Option("--auth <mode>", "Authentication mode")
      .choices(["apikey", "chatgpt", "unknown"])
      .default("unknown"),
  )
  .requiredOption("--model <model>", "Model used for the turn")
  .option(
    "--api-equivalent",
    "Show comparison dollars for subscriptions",
    false,
  )
  .option("--pricing <file>", "Override the price catalog")
  .option("--json", "Print structured JSON", false)
  .action(async (path: string, options) => {
    const parsed = parseExecJsonl(
      (await readFile(resolve(path), "utf8")).split(/\r?\n/),
    );
    if (!parsed.usage)
      throw new Error("No valid turn.completed usage event was found.");
    const receipt = calculateReceipt({
      authMode: options.auth as AuthMode,
      catalog: await loadPriceCatalog(options.pricing),
      includeApiEquivalent: options.apiEquivalent,
      model: options.model,
      usage: parsed.usage,
    });
    if (options.json) printJson(receipt);
    else {
      process.stdout.write(`${renderReceipt(receipt)}\n`);
      printWarnings(receipt.warnings);
    }
  });

program
  .command("xray")
  .description(
    "Summarize Codex model-visible prompt JSON without echoing prompt text",
  )
  .argument("<prompt-input.json>", "Output from `codex debug prompt-input`")
  .option("--json", "Print structured JSON", false)
  .action(async (path: string, options) => {
    const report = analyzePromptInput(
      JSON.parse(await readFile(resolve(path), "utf8")),
    );
    if (options.json) printJson(report);
    else {
      process.stdout.write(
        `Estimated prompt size: ${report.estimatedTokens.toLocaleString("en-US")} tokens (${report.totalCharacters.toLocaleString("en-US")} characters)\n`,
      );
      for (const [role, summary] of Object.entries(report.byRole)) {
        process.stdout.write(
          `- ${role}: ${summary.items} items, ~${summary.estimatedTokens.toLocaleString("en-US")} tokens\n`,
        );
      }
    }
  });

program
  .command("snapshot")
  .description(
    "Show the largest known Codex context contributors and next actions",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--top <number>", "Maximum contributors to show", positiveInteger, 5)
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const report = await auditCodexSurface({
      codexHome: home,
      ...scope,
    });
    const snapshot = buildAuditSnapshot(report, { top: options.top });
    if (options.json) printJson(snapshot);
    else process.stdout.write(renderAuditSnapshot(snapshot));
  });

program
  .command("budget")
  .description("Check known local context against a reviewable token budget")
  .option("--codex-home <path>", "Codex home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--policy <file>", "Versioned YAML budget policy")
  .option(
    "--max-known-tokens <number>",
    "Maximum estimated known startup tokens",
    positiveTokenLimit,
  )
  .option(
    "--max-contributor-tokens <number>",
    "Maximum estimated tokens for the largest known contributor",
    positiveTokenLimit,
  )
  .addOption(
    new Option(
      "--unknown <mode>",
      "How unmeasured surfaces affect the budget",
    ).choices(["warn", "fail"]),
  )
  .addOption(
    new Option(
      "--agent <agent>",
      "Agent surface to budget; `all` applies the limit to the heaviest single agent session",
    )
      .choices(["all", ...BUDGET_AGENTS])
      .default("all"),
  )
  .option(
    "--claude-home <path>",
    "Include user-level Claude Code guidance/memory from this directory (defaults to CLAUDE_CONFIG_DIR when set)",
  )
  .option("--json", "Print structured JSON", false)
  .option(
    "--fail-on-exceed",
    "Exit with status 2 for blocking budget findings",
    false,
  )
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    let policyPath: string | undefined = options.policy
      ? resolve(options.policy)
      : undefined;
    if (
      !policyPath &&
      options.maxKnownTokens === undefined &&
      options.maxContributorTokens === undefined
    ) {
      const discovered = join(scope.projectRoot, DEFAULT_BUDGET_POLICY_FILE);
      if (existsSync(discovered)) policyPath = discovered;
    }
    const policy = policyPath
      ? parseContextBudgetPolicy(await readFile(policyPath, "utf8"))
      : undefined;
    const maxKnownTokens = options.maxKnownTokens ?? policy?.maxKnownTokens;
    const maxContributorTokens =
      options.maxContributorTokens ?? policy?.maxContributorTokens;
    if (maxKnownTokens === undefined && maxContributorTokens === undefined) {
      throw new Error(
        `Provide --max-known-tokens, --max-contributor-tokens, or --policy with a numeric limit (or run \`ctxwise init\` to create ${DEFAULT_BUDGET_POLICY_FILE}).`,
      );
    }
    const audit = await auditCodexSurface({ codexHome: home, ...scope });
    const codexSnapshot = buildAuditSnapshot(audit, { top: 1 });
    const agent = options.agent as BudgetAgentSelection;
    let snapshot = codexSnapshot;
    let breakdown: BudgetAgentBreakdown | undefined;
    if (agent !== "codex") {
      const explicitClaudeHome =
        options.claudeHome ?? process.env.CLAUDE_CONFIG_DIR;
      const multi = await auditMultiAgentSurface({
        ...scope,
        codexHome: home,
        codexAudit: audit,
        ...(explicitClaudeHome
          ? { claudeHome: claudeHome(explicitClaudeHome) }
          : {}),
      });
      const combined = combineBudgetSnapshots(codexSnapshot, multi, agent);
      snapshot = combined.snapshot;
      breakdown = combined.breakdown;
    }
    const report = evaluateContextBudget(snapshot, {
      maxKnownTokens,
      maxContributorTokens,
      unknown: options.unknown ?? policy?.unknown ?? "warn",
    });
    const policyLabel = policyPath
      ? relativeDisplayPath(scope.projectRoot, policyPath)
      : undefined;
    if (options.json) {
      printJson({
        ...report,
        agent,
        ...(breakdown ? { agentBreakdown: breakdown } : {}),
        ...(policyLabel ? { policy: policyLabel } : {}),
      });
    } else {
      process.stdout.write(renderContextBudget(report));
      if (breakdown) process.stdout.write(renderBudgetBreakdown(breakdown));
      if (policyLabel) process.stdout.write(`Policy: ${policyLabel}\n`);
    }
    if (options.failOnExceed && report.summary.blocking > 0) {
      process.exitCode = 2;
    }
  });

program
  .command("audit")
  .description(
    "Audit Codex config, guidance, skills, agents, and MCP declarations",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const report = await auditCodexSurface({
      codexHome: home,
      ...scope,
    });
    if (options.json) printJson(report);
    else {
      process.stdout.write(
        `CtxWise audit · ~${report.estimatedKnownStartupTokens.toLocaleString("en-US")} known startup tokens · ${report.skills.length} skills · ${report.plugins.length} plugins · ${report.mcpServers.length} MCP servers\n`,
      );
      for (const finding of report.findings)
        process.stdout.write(`- [${finding.severity}] ${finding.message}\n`);
    }
  });

program
  .command("map")
  .description(
    "Render a bounded, local Mermaid map of the Codex context surface",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option(
    "--max-skills <number>",
    "Maximum skill detail nodes",
    positiveInteger,
    12,
  )
  .option(
    "--max-sources <number>",
    "Maximum config and guidance detail nodes",
    positiveInteger,
    12,
  )
  .option("--out <file>", "Write Mermaid to a file instead of stdout")
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const report = await auditCodexSurface({
      codexHome: home,
      ...scope,
    });
    const map = renderContextMap(report, {
      maxSkills: options.maxSkills,
      maxSources: options.maxSources,
    });
    if (options.out) {
      const destination = resolve(options.out);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, map, "utf8");
      process.stdout.write(`Wrote ${destination}\n`);
    } else {
      process.stdout.write(map);
    }
  });

program
  .command("profile")
  .description("Compile reviewable YAML into native Codex profile files")
  .argument("<policy.yaml>", "CtxWise policy file")
  .option("--out <directory>", "Staging output", ".ctxwise/profiles")
  .option("--install", "Install with backup into CODEX_HOME", false)
  .option("--codex-home <path>", "Codex home directory")
  .option("--dry-run", "Print generated TOML without writing", false)
  .action(async (path: string, options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home);
    const audit = await auditCodexSurface({
      codexHome: home,
      ...scope,
    });
    const pathCandidates = new Map<string, Set<string>>();
    for (const skill of audit.skills) {
      const absolutePath = resolveAuditPath(skill.path, {
        codexHome: home,
        projectRoot: scope.projectRoot,
      });
      if (!absolutePath) continue;
      const candidates = pathCandidates.get(skill.name) ?? new Set<string>();
      candidates.add(absolutePath);
      pathCandidates.set(skill.name, candidates);
    }
    const skillPaths = Object.fromEntries(
      [...pathCandidates]
        .filter(([, candidates]) => candidates.size === 1)
        .map(([name, candidates]) => [name, [...candidates][0]!]),
    );
    const profiles = await compileProfilesFromFile(resolve(path), {
      skillPaths,
    });
    for (const profile of profiles) {
      if (options.dryRun) {
        process.stdout.write(`# ${profile.fileName}\n${profile.toml}`);
      } else if (options.install) {
        const installed = await installProfile({
          codexHome: home,
          fileName: profile.fileName,
          toml: profile.toml,
        });
        process.stdout.write(`Installed ${installed.destination}\n`);
        if (installed.backupPath)
          process.stdout.write(`Backup ${installed.backupPath}\n`);
      } else {
        const destination = resolve(options.out, profile.fileName);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, profile.toml, "utf8");
        process.stdout.write(`Staged ${destination}\n`);
      }
      for (const warning of profile.warnings)
        process.stderr.write(`${pc.yellow("warning:")} ${warning}\n`);
    }
  });

program
  .command("lock")
  .description("Write a redacted capability lockfile")
  .option("--codex-home <path>", "Codex home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--out <file>", "Output path", "ctxwise.lock.json")
  .option(
    "--all-agents",
    "Include Claude Code, Cursor, and MCP project surfaces in the lockfile",
    false,
  )
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const lock = await buildCapabilityLock({
      codexHome: home,
      ...scope,
      ...(options.allAgents ? { includeMultiAgent: true } : {}),
    });
    const destination = resolve(options.out);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
    process.stdout.write(
      `Wrote ${destination} (${lock.entries.length} entries)\n`,
    );
  });

program
  .command("drift")
  .description(
    "Compare a capability lock against a file or the live context surface",
  )
  .argument("[baseline]", "Baseline capability lockfile", "ctxwise.lock.json")
  .option(
    "--current <file>",
    "Compare with another lockfile instead of live context",
  )
  .option("--codex-home <path>", "Codex home directory for a live comparison")
  .option(
    "--project <path>",
    "Explicit project root for a live comparison; auto-detected by default",
  )
  .option(
    "--all-agents",
    "Include Claude Code, Cursor, and MCP project surfaces in live comparison",
    false,
  )
  .option(
    "--policy <file>",
    "Versioned YAML fail-closed drift policy with reviewed path rules",
  )
  .option("--json", "Print structured JSON", false)
  .option(
    "--fail-on-drift",
    "Exit with status 2 when drift is detected (or when the drift policy blocks)",
    false,
  )
  .action(async (baselinePath: string, options) => {
    const baseline = parseCapabilityLock(
      JSON.parse(await readFile(resolve(baselinePath), "utf8")),
    );
    let current;
    let projectRootForPolicy: string | undefined;
    if (options.current) {
      current = parseCapabilityLock(
        JSON.parse(await readFile(resolve(options.current), "utf8")),
      );
      if (options.project) {
        projectRootForPolicy = resolve(options.project);
      }
    } else {
      const home = codexHome(options.codexHome);
      const scope = await commandProjectScope(home, options.project);
      projectRootForPolicy = scope.projectRoot;
      const includeMultiAgent =
        Boolean(options.allAgents) || Boolean(baseline.includeMultiAgent);
      current = await buildCapabilityLock({
        codexHome: home,
        ...scope,
        ...(includeMultiAgent ? { includeMultiAgent: true } : {}),
      });
    }
    const report = compareCapabilityLocks(baseline, current);

    if (!options.policy) {
      if (options.json) printJson(report);
      else {
        const { summary } = report;
        process.stdout.write(
          `CtxWise drift · ${report.status} · ${summary.total} changes (+${summary.added} -${summary.removed} ~${summary.changed}) · ${summary.bytesDelta >= 0 ? "+" : ""}${summary.bytesDelta.toLocaleString("en-US")} bytes\n`,
        );
        for (const change of report.changes)
          process.stdout.write(`${renderDriftChange(change)}\n`);
      }
      if (options.failOnDrift && report.status === "drifted") {
        process.exitCode = 2;
      }
      return;
    }

    const policyPath = resolve(options.policy);
    const policy = parseDriftPolicy(await readFile(policyPath, "utf8"));
    const evaluation = evaluateDriftPolicy(report, policy);
    const policyLabel = relativeDisplayPath(
      projectRootForPolicy ?? process.cwd(),
      policyPath,
    );

    if (options.json) {
      printJson({
        ...report,
        policy: {
          path: policyLabel,
          ...evaluation,
        },
      });
    } else {
      process.stdout.write(
        renderDriftPolicyReport(report, evaluation, policyLabel),
      );
    }

    if (options.failOnDrift && evaluation.blocking) {
      process.exitCode = 2;
    }
  });

program
  .command("quota")
  .description(
    "Read the current Codex plan and quota window through local app-server",
  )
  .option("--codex-command <path>", "Codex executable", "codex")
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const invocation = await resolveCodexInvocation(options.codexCommand);
    const snapshot = await queryAccountSnapshot({
      command: invocation.command,
      commandPrefixArgs: invocation.prefixArgs,
    });
    if (options.json) printJson(snapshot);
    else process.stdout.write(`${renderAccountSnapshot(snapshot)}\n`);
  });

program
  .command("doctor")
  .description("Check local runtime and Codex executable availability")
  .option("--codex-command <path>", "Codex executable", "codex")
  .action(async (options) => {
    process.stdout.write(`Node ${process.version}: ok\n`);
    const invocation = await resolveCodexInvocation(options.codexCommand);
    const command = await localExecutable(invocation.command).catch(
      () => undefined,
    );
    await new Promise<void>((resolveDoctor) => {
      if (!command) {
        process.stdout.write(
          "Codex: unavailable (check the local executable)\n",
        );
        resolveDoctor();
        return;
      }
      const child = spawn(command, [...invocation.prefixArgs, "--version"], {
        shell: false,
        windowsHide: true,
      });
      let output = "";
      let settled = false;
      const finishDoctor = (message: string): void => {
        if (settled) return;
        settled = true;
        process.stdout.write(`${message}\n`);
        resolveDoctor();
      };
      child.stdout.on(
        "data",
        (chunk: Buffer | string) => (output += chunk.toString()),
      );
      child.on("error", (error) => {
        finishDoctor(`Codex: unavailable (${error.message})`);
      });
      child.on("close", (code) => {
        finishDoctor(
          code === 0
            ? `Codex ${output.trim()}: ok`
            : `Codex: unavailable (exit ${code ?? "unknown"})`,
        );
      });
    });
    const catalog = await loadPriceCatalog();
    process.stdout.write(`Price catalog ${catalog.effectiveDate}: ok\n`);
  });

program
  .command("demo")
  .description("Try Context Impact on a synthetic monorepo entirely in memory")
  .option("--json", "Print structured JSON", false)
  .action((options) => {
    const report = demoImpact();
    if (options.json) printJson(report);
    else {
      process.stdout.write(
        "Synthetic monorepo · only the root AGENTS.md grew by 1,024 bytes\n\n" +
          renderImpactText(report),
      );
    }
  });

program
  .command("impact")
  .description(
    "Compare Codex project instructions across two Git commits, including unchanged nested scopes",
  )
  .requiredOption(
    "--base <revision>",
    "Base commit available in the local repository",
  )
  .option("--head <revision>", "Candidate commit", "HEAD")
  .option("--project <path>", "Git repository", ".")
  .option(
    "--max-bytes <bytes>",
    "Shared project instruction budget (default 32768)",
    byteBudget,
  )
  .option(
    "--fallback <filename>",
    "Additional instruction filename, repeat in order",
    collect,
    [],
  )
  .option(
    "--fail-on-regression",
    "Exit 2 for new losses or incomplete coverage",
    false,
  )
  .addOption(
    new Option("--json", "Print structured JSON").conflicts("markdown"),
  )
  .option("--markdown", "Render a GitHub job summary", false)
  .action(async (options) => {
    const report = await analyzeImpact({
      projectRoot: resolve(options.project),
      base: options.base,
      head: options.head,
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      fallbackFilenames: options.fallback,
    });
    if (options.json) printJson(report);
    else
      process.stdout.write(
        options.markdown
          ? renderImpactMarkdown(report)
          : renderImpactText(report),
      );
    if (
      options.failOnRegression &&
      (report.hasRegressions || report.coverage !== "complete")
    ) {
      process.exitCode = 2;
    }
  });

program
  .command("codex-doctor")
  .description(
    "Audit OpenAI Codex AGENTS.override.md / AGENTS.md hierarchy against the 32 KiB truncation limit",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option(
    "--cwd <path>",
    "Working directory inside project to trace hierarchical chain",
  )
  .option(
    "--fail-on-issues",
    "Exit with status 2 when truncation, empty override shadowing, or config errors are found",
    false,
  )
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project, options.cwd);
    const workingDirectory = options.cwd
      ? resolve(options.cwd)
      : scope.workingDirectory;
    const report = await runCodexDoctor({
      codexHome: home,
      projectRoot: scope.projectRoot,
      workingDirectory,
    });
    if (options.json) printJson(report);
    else process.stdout.write(renderCodexDoctorReport(report));
    if (
      options.failOnIssues &&
      (report.status === "error" ||
        report.status === "truncated" ||
        report.findings.some((f) => f.code === "empty-override-shadows-agents"))
    ) {
      process.exitCode = 2;
    }
  });

program
  .command("agents")
  .description(
    "Audit startup context across Claude Code (CLAUDE.md), OpenAI Codex (AGENTS.md), and Cursor",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--claude-home <path>", "Claude home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--json", "Print structured JSON", false)
  .option(
    "--fail-on-divergence",
    "Exit with status 1 when CLAUDE.md and AGENTS.md instructions have diverged",
    false,
  )
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const claudeDir = claudeHome(options.claudeHome);
    const report = await auditMultiAgentSurface({
      ...scope,
      codexHome: home,
      claudeHome: claudeDir,
    });
    if (options.json) printJson(report);
    else process.stdout.write(renderMultiAgentReport(report));
    if (options.failOnDivergence && report.parityStatus === "diverged") {
      process.stderr.write(
        `${pc.red("error:")} CLAUDE.md and AGENTS.md differ. Preview changes with \`ctxwise sync --dry-run\`.\n`,
      );
      process.exitCode = 1;
    }
  });

program
  .command("sync")
  .description(
    "Synchronize and optionally compress instructions between AGENTS.md, CLAUDE.md, and Cursor rules",
  )
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .addOption(
    new Option("--from <source>", "Canonical source file")
      .choices(["auto", "agents", "claude"])
      .default("auto"),
  )
  .option(
    "--cursor",
    "Also generate .cursor/rules/ctxwise.mdc from the canonical instructions",
    false,
  )
  .option(
    "--compress",
    "Compact excess blank lines and consecutive duplicate list items. Review changes before applying.",
    false,
  )
  .option(
    "--dry-run",
    "Preview synchronized targets without writing files",
    false,
  )
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const home = codexHome();
    const scope = await commandProjectScope(home, options.project);
    const targets: SupportedAgentId[] = options.cursor
      ? ["claude", "codex", "cursor"]
      : ["claude", "codex"];
    const result = await syncAgentGuidance({
      projectRoot: scope.projectRoot,
      from: options.from as "auto" | "agents" | "claude",
      targets,
      compress: Boolean(options.compress),
      dryRun: Boolean(options.dryRun),
    });
    if (options.json) printJson(result);
    else {
      process.stdout.write(
        `CtxWise sync · source ${result.sourcePath}${result.dryRun ? " (dry-run)" : ""}\n`,
      );
      if (result.conflicts.length) {
        process.stdout.write(
          `Divergent targets: ${result.conflicts.join(", ")}. Choose --from agents or --from claude before writing.\n`,
        );
      }
      for (const target of result.writtenTargets) {
        const savings =
          target.savedTokens > 0
            ? ` (saved ~${target.savedTokens.toLocaleString("en-US")} tokens)`
            : "";
        process.stdout.write(
          `- ${target.action} ${target.path} (~${target.estimatedTokens.toLocaleString("en-US")} tokens)${savings}${target.backupPath ? " · backup " + target.backupPath : ""}\n`,
        );
      }
    }
  });

program
  .command("mcp-compare")
  .description("Compare two saved MCP tools/list responses offline")
  .argument("<before>", "Baseline manifest")
  .argument("<after>", "Candidate manifest")
  .option(
    "--must-keep <tool>",
    "Require a tool name or server/tool. Repeatable. Exit 2 if missing.",
    collect,
    [],
  )
  .option("--json", "Print structured JSON", false)
  .action(async (before: string, after: string, options) => {
    const report = compareMcpManifests(
      await readManifest(before),
      await readManifest(after),
      options.mustKeep,
    );
    if (options.json) printJson(report);
    else process.stdout.write(renderMcpManifestComparison(report));
    if (!report.passed) process.exitCode = 2;
  });

program
  .command("mcp-wrap")
  .description(
    "Print a local MCP Diet configuration preview for project stdio servers. Review before use.",
  )
  .option("--project <path>", "Project directory", ".")
  .addOption(
    new Option("--format <target>", "Output format")
      .choices(["toml", "json", "vscode"])
      .default("toml"),
  )
  .option(
    "--server <name>",
    "Include only this server. Repeatable.",
    collect,
    [],
  )
  .option(
    "--read-only",
    "Ask MCP Diet to filter tools using read-only hints",
    false,
  )
  .action(async (options) => {
    const declarations = await discoverMcpDeclarations({
      projectRoot: resolve(options.project),
    });
    const snippet = generateMcpDietWrapperSnippet(declarations, {
      containerKey: options.format === "vscode" ? "servers" : "mcpServers",
      ...(options.server.length ? { serverNames: options.server } : {}),
      readOnly: options.readOnly,
    });
    if (snippet.skippedServers.length)
      process.stderr.write(
        `Skipped ${snippet.skippedServers.length} server(s). Review the generated entries locally.\n`,
      );
    if (!snippet.wrappedServers.length)
      throw new Error("No eligible project stdio servers to wrap.");
    process.stdout.write(
      (options.format === "toml" ? snippet.toml : snippet.json).trimEnd() +
        "\n",
    );
  });

program
  .command("mcp-xray")
  .description(
    "Profile MCP tool-schema token weights and identify bloated tools for tree-shaking",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--claude-home <path>", "Claude home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option(
    "--schema-file <path>",
    "Saved MCP tools/list JSON payload to analyze offline",
  )
  .option(
    "--probe-stdio",
    "Launch declared stdio servers to request tools/list. Use only with trusted configurations.",
    false,
  )
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const claudeDir = claudeHome(options.claudeHome);
    const declarations = await discoverMcpDeclarations({
      projectRoot: scope.projectRoot,
      codexHome: home,
      claudeHome: claudeDir,
    });
    const evidence = await collectMcpEvidence(declarations, {
      ...(options.schemaFile
        ? { schemaPayload: await readManifest(options.schemaFile) }
        : {}),
      probeStdio: options.probeStdio,
      repoRoot: scope.projectRoot,
    });
    const report = buildMcpXrayReport({ declarations, ...evidence });
    if (options.json) printJson(report);
    else process.stdout.write(renderMcpXrayReport(report));
  });

program
  .command("mcp-prune")
  .description(
    "Inspect or disable high-weight MCP servers in .mcp.json and .codex/config.toml with automatic .bak backups",
  )
  .option("--codex-home <path>", "Codex home directory")
  .option("--claude-home <path>", "Claude home directory")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option(
    "--disable <servers>",
    "Comma-separated or repeatable list of MCP server names to disable",
    collect,
    [],
  )
  .option(
    "--schema-file <path>",
    "Saved MCP tools/list JSON payload to analyze offline",
  )
  .option(
    "--probe-stdio",
    "Launch declared stdio servers to request tools/list. Use only with trusted configurations.",
    false,
  )
  .option(
    "--dry-run",
    "Preview configuration changes without modifying files",
    false,
  )
  .option("--no-backup", "Skip writing .bak backup files before pruning")
  .option("--json", "Print structured JSON", false)
  .action(async (options) => {
    const home = codexHome(options.codexHome);
    const scope = await commandProjectScope(home, options.project);
    const claudeDir = claudeHome(options.claudeHome);
    const declarations = await discoverMcpDeclarations({
      projectRoot: scope.projectRoot,
      codexHome: home,
      claudeHome: claudeDir,
    });
    const evidence = await collectMcpEvidence(declarations, {
      ...(options.schemaFile
        ? { schemaPayload: await readManifest(options.schemaFile) }
        : {}),
      probeStdio: options.probeStdio,
      repoRoot: scope.projectRoot,
    });
    const report = await pruneMcpServers({
      projectRoot: scope.projectRoot,
      codexHome: home,
      claudeHome: claudeDir,
      disableServers: options.disable,
      ...evidence,
      dryRun: Boolean(options.dryRun),
      backup: options.backup !== false,
    });
    if (options.json) printJson(report);
    else process.stdout.write(renderMcpPruneReport(report));
  });

program
  .command("shield")
  .description(
    "Scan agent context files (CLAUDE.md, AGENTS.md, skills, MCP configs) for leaked secrets and prompt injection",
  )
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--claude-home <path>", "Claude home directory")
  .option(
    "--sarif <file>",
    "Write SARIF 2.1.0 report to a file for GitHub Code Scanning",
  )
  .option("--json", "Print structured JSON", false)
  .option(
    "--fail-on-risk",
    "Exit with status 2 when high or critical security risks are found",
    false,
  )
  .option(
    "--strict",
    "Exit with status 2 when any security or config-hygiene finding (including medium/low warnings) is detected",
    false,
  )
  .action(async (options) => {
    const home = codexHome();
    const scope = await commandProjectScope(home, options.project);
    const explicitClaudeHome =
      options.claudeHome ?? process.env.CLAUDE_CONFIG_DIR;
    const report = await runContextShield({
      projectRoot: scope.projectRoot,
      ...(explicitClaudeHome
        ? { claudeHome: claudeHome(explicitClaudeHome) }
        : {}),
    });
    if (options.sarif) {
      const sarifPath = resolve(options.sarif);
      await mkdir(dirname(sarifPath), { recursive: true });
      await writeFile(
        sarifPath,
        `${JSON.stringify(buildShieldSarif(report), null, 2)}\n`,
        "utf8",
      );
    }
    if (options.json) printJson(report);
    else process.stdout.write(renderShieldReport(report));
    if (
      (options.failOnRisk &&
        (report.summary.critical > 0 || report.summary.high > 0)) ||
      (options.strict && report.summary.total > 0)
    ) {
      process.exitCode = 2;
    }
  });

program
  .command("preset")
  .description(
    "List or apply curated context budget and agent guidance presets for common stacks",
  )
  .argument("[name]", "Preset name to apply (omit to list available presets)")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option(
    "--with-guidance",
    "Also write starter AGENTS.md and CLAUDE.md files from the preset",
    false,
  )
  .option("--json", "Print structured JSON", false)
  .action(async (name: string | undefined, options) => {
    if (!name) {
      const presets = await listBuiltInPresets();
      if (options.json) printJson(presets);
      else {
        process.stdout.write(
          `CtxWise presets (${presets.length} available):\n`,
        );
        for (const preset of presets) {
          process.stdout.write(
            `- ${preset.name} (${preset.stack}) · <= ${preset.budget.maxKnownTokens.toLocaleString("en-US")} tokens — ${preset.description}\n`,
          );
        }
      }
      return;
    }
    const home = codexHome();
    const scope = await commandProjectScope(home, options.project);
    const applied = await applyPresetToProject({
      presetName: name,
      projectRoot: scope.projectRoot,
      writeGuidance: Boolean(options.withGuidance),
    });
    if (options.json) printJson(applied);
    else {
      process.stdout.write(
        `Applied preset ${applied.preset.name} -> ${applied.budgetPath}\n`,
      );
      for (const gPath of applied.guidancePaths) {
        process.stdout.write(`Wrote ${gPath}\n`);
      }
    }
  });

program
  .command("init")
  .description(
    "Initialize a project with a stack preset budget and starter AGENTS.md / CLAUDE.md guidance",
  )
  .argument("[preset]", "Preset name to apply")
  .option("--preset <name>", "Preset name to apply")
  .option("--project <path>", "Explicit project root; auto-detected by default")
  .option("--no-guidance", "Skip writing starter AGENTS.md and CLAUDE.md files")
  .option("--json", "Print structured JSON", false)
  .action(async (presetArg: string | undefined, options) => {
    const presetName = options.preset ?? presetArg ?? "nextjs-typescript";
    const home = codexHome();
    const scope = await commandProjectScope(home, options.project);
    const applied = await applyPresetToProject({
      presetName,
      projectRoot: scope.projectRoot,
      writeGuidance: options.guidance !== false,
    });
    if (options.json) printJson(applied);
    else {
      process.stdout.write(
        `Applied preset ${applied.preset.name} -> ${applied.budgetPath}\n`,
      );
      for (const gPath of applied.guidancePaths) {
        process.stdout.write(`Wrote ${gPath}\n`);
      }
    }
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  process.stderr.write(`${pc.red("error:")} ${(error as Error).message}\n`);
  process.exitCode = 1;
});
