# Maintenance benchmark

**Six historical gates calibrated. No model trials recorded.** The question is whether removing an irrelevant skill catalog changes the tokens and time needed to deliver an accepted maintenance patch. Six historical tasks, two conditions and three repeats give 18 matched pairs and 36 planned attempts.

## Verify the history offline

Use Node 22.12.0+ and Git. From the CtxWise root, with the two complete Git histories in sibling directories named `ctxwise` and `agent-wire-tap`, run

```sh
node benchmarks/maintenance/run.mjs preflight
node benchmarks/maintenance/run.mjs plan
node benchmarks/maintenance/run.mjs template > observations.json
```

An optional argument to `preflight` selects a different parent directory containing both repositories. The script uses Git object reads with lazy fetching disabled. It checks each reference's parent, the before/after source markers and the historical test selectors, then reports the acceptance test blob IDs. It never checks out code, runs historical tests, installs profiles, calls models or reads session logs. Passing this check establishes provenance only.

The [task manifest](tasks.json) pins full commits, prompts, acceptance tests, expected counts and review criteria. Each task is scoped to one behavior even when its reference commit shipped several changes.

| Project        | Task                                            | Base      | Reference                                                                                           |
| -------------- | ----------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------- |
| CtxWise        | Preserve filtered progress and resume semantics | `168c7c8` | [75a8fca](https://github.com/FramY2/ctxwise/commit/75a8fca4e9a8ce87876de7f4a3bbe59a5c1c09e4)        |
| CtxWise        | Show the secondary quota window                 | `819630d` | [7b5ec03](https://github.com/FramY2/ctxwise/commit/7b5ec035f169418d6a66a7e9c8cfddc04a68da8a)        |
| CtxWise        | Add the Java Spring Boot preset                 | `88c0002` | [9889bf1](https://github.com/FramY2/ctxwise/commit/9889bf15abc808d61c2c1f8e5bee53295331ddc3)        |
| Agent Wire Tap | Fail assertions on empty captures               | `a4a2bc9` | [e730a46](https://github.com/FramY2/agent-wire-tap/commit/e730a4683edf0add2c15e5361574b9bb845e2827) |
| Agent Wire Tap | Count unnamed and built-in tools                | `c6412a3` | [d8b2552](https://github.com/FramY2/agent-wire-tap/commit/d8b25524d0d71bb9f6697bbf7321be8bf3917f10) |
| Agent Wire Tap | Check serialized tool ordering                  | `54aad03` | [d373928](https://github.com/FramY2/agent-wire-tap/commit/d37392871991a6b962202805717bb677e8ea510a) |

## Reproduce the acceptance checks

The [calibration record](calibration.json) covers **11 selected tests**. All 11 failed on their respective base snapshots with the expected missing behavior, then passed against the corresponding reference snapshots. The selected tests check specific changes. Broader suites, independent review criteria and model performance remain outside this result.

```sh
node benchmarks/maintenance/calibrate.mjs
```

This separate command runs the reviewed historical tests. It requires locally installed CtxWise development dependencies and accepts the same optional parent directory. It verifies the plan digest and preflight before materializing an allowlist of source files and the reference test blob in disposable directories. Both sides use the same local Vitest, YAML and Zod versions, recorded in the output, rather than installing historical dependency trees. The Spring test includes a known working preset on both sides. The mixed-tools test uses a mock client against an ephemeral loopback server. The child environment uses temporary home directories and excludes credentials. No live model or external endpoint is used.

The calibrator checks the number and names of selected tests, the expected base failure signatures, and successful reference exits. If a pinned plan changes, review the new source files and tests before changing the approved digest. The ordinary unit test only checks that the saved record still matches the plan.

## Protocol for a future authorized study

1. Freeze the plan digest, Node and Codex CLI versions, platform, sandbox, dependencies and machine. Use one isolated snapshot of each base tree per attempt. Keep Git history, future revisions, this manifest, user data and prior patches outside the agent's workspace. Review historical dependencies and tests before running anything in isolation. Disable external network access for the patch and test environment. The mixed-tools test needs local loopback.
2. Materialize the exact UTF-8 files from `plan.catalog` under a disposable Codex home. Baseline enables those 24 inert skills. Focused disables those same paths in a CtxWise profile. Keep all other settings identical. Verify discovery separately before the study, record SHA-256 digests of the two resolved, path-normalized profile configurations and keep a sanitized setup manifest. Stop if the observed catalog difference does not match the plan.
3. Use `plan.runs` in order. Alternate the first condition across tasks and repeats. Each condition starts nine pairs. Request only `gpt-6.3-astra` at medium effort. If unavailable, stop and retain pending rows. A request does not attest the served model. Present exactly `plan.instructions`, one blank line and the task's `prompt`. Allow a single attempt with no replacement retries. Stop at 600,000 ms or 120,000 input-plus-output tokens, including tool round trips. Capture elapsed wall time from agent launch to final patch or termination, excluding setup and independent grading.
4. Grade blind to condition. Require a targeted regression test in the patch, no weakened tests or unrelated changes, the base suite still passing and the task's `review` criterion met. Account for pre-existing failures by checking the clean base first. For the historical oracle, use a separate evaluation copy of the proposed production patch with the named test file from the reference commit at its original path. Confirm its Git blob ID against preflight. Run the local Vitest binary with `run <test> -t "<selectors joined by |>"`. Require exactly `expectedTests` selected and passed, with no selected skips. Only the named subset of a larger release is in scope. Before any model trials verify each oracle fails on the base behavior and passes on the reference. If that cannot be established, revise and re-freeze the protocol first.

## Record and score

Edit the generated UTF-8 template outside any tested checkout. Keep the plan hash, row IDs and order intact. Supply three-part numeric Node and CLI versions and distinct lowercase 64-hex profile hashes. Only the fixed fields in that template are accepted. Do not copy prompts, patches, transcripts, headers, local paths, account identifiers or credentials.

- Use `pending` with null metrics until attempted. Record `pass`, `fail`, `timeout`, `budget` or `error` for every attempted row. A failed gate is a failure even if the agent claimed completion. Record infrastructure errors instead of dropping those rows.
- Enter exact nonnegative integer `inputTokens`, `cachedInputTokens`, `outputTokens` and `elapsedMs`, summed across all turns of the attempt where applicable. Use null for unavailable values. Never substitute a prompt estimate or convert these counts to money. Cache hits are a subset of input and are counted once.

Send a single sanitized UTF-8 JSON document to standard input. The scorer accepts up to 128 KiB, including any byte order mark and trailing whitespace. It rejects file arguments.

On a POSIX shell, redirect the saved sheet.

```sh
node benchmarks/maintenance/run.mjs score < observations.json
```

In PowerShell, pipe the sheet as a single string.

```powershell
Get-Content -LiteralPath .\observations.json -Encoding utf8 -Raw | node benchmarks/maintenance/run.mjs score
```

The scorer emits only a summary, pair outcomes, validated environment metadata and hashes. The observation digest covers the parsed sheet serialized as compact JSON in field order. The scorer cannot independently attest execution, timing or correctness.

**Primary outcome** is the number of verified passes out of 18 planned attempts per condition, with pending and failed attempts disclosed. A nominal pass missing positive total tokens or elapsed time is unverified. A pass exceeding either cap is a failure. Tokens per pass divide all attempted token usage, including failures, by verified passes. Missing usage or zero passes withholds this metric. Totals for partial studies cover attempted rows only.

**Matched comparisons** use only pairs with two verified passes. Positive percentages mean a reduction, calculated as 100 × (baseline − focused) / baseline. Per-pair values remain visible, including losses. Aggregate reductions and median paired token reduction are withheld unless all 18 pairs qualify. Report failures and pending rows alongside the metrics. These six public historical cases may be familiar to a model. Repeats share tasks, and a controlled catalog does not represent every user's configuration.

The [scorer tests](../../tests/unit/maintenance-benchmark.test.ts) use synthetic observations exclusively. They exercise accounting and rejection rules and provide no evidence of model performance.
