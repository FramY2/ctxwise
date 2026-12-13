---
name: ctxwise
description: Use only when the user explicitly invokes CtxWise to inspect Codex project instructions, compare committed revisions, review saved MCP tool lists, check budgets and configuration drift, or read a specified usage receipt with the installed CtxWise CLI.
---

# CtxWise

Run the installed `ctxwise` CLI only for the task the user requests. Start
with `ctxwise --version`. If unavailable, explain the missing CLI and stop.
Commands marked 2.0 need a matching CLI. Do not silently substitute estimates.

## Choose a local check

- `ctxwise codex-doctor` explains the instruction chain from the project root
  to the current working directory. `ctxwise snapshot` ranks known startup
  contributors. `ctxwise agents` reports multi-agent estimates and parity.
- `ctxwise impact --base HEAD~1 --head HEAD` (2.0) compares two committed
  revisions. Supply the user's requested refs as separate arguments. The
  default project budget is 32,768 bytes. Use explicit `--max-bytes` and
  repeated `--fallback` options for other settings. Report affected scopes,
  omitted bytes, the first affected line and any unknown coverage. Avoid
  reading raw instructions into a shared report.
- `ctxwise mcp-compare before.json after.json --must-keep restore` (2.0)
  compares user-supplied, complete `tools/list` files. Repeat `--must-keep`
  for each required tool. A missing required tool exits 2. Presence alone
  does not verify its schema or behavior.
- `ctxwise mcp-xray` inventories declarations. Use `--schema-file` for a
  saved response. Use `--probe-stdio` only if the user requests it and
  trusts the programs in the configuration.
- `ctxwise budget --max-known-tokens 4000` checks an illustrative threshold.
  Prefer an existing policy with `ctxwise budget`. Use `--fail-on-exceed`
  only for a requested gate. `ctxwise drift` compares against a saved lock.
- `ctxwise shield --fail-on-risk` checks agent files for possible issues.
  Share categories and counts without exposing values or sensitive paths.
- `ctxwise sync --dry-run` previews root changes. Resolve conflicts with an
  explicit source only when authorized. `ctxwise mcp-prune --disable NAME
--dry-run` previews removal. `ctxwise profile policy.yaml --dry-run`
  previews a profile. Actual changes, installations and live runs require
  authorization for their effects.
- `ctxwise receipt FILE.jsonl --model MODEL_ID` reads a specific supplied Codex usage stream.
  `ctxwise quota` starts a local Codex account query. `ctxwise run` starts a
  real model turn and can consume quota.

## Evidence and privacy

Keep exact, estimated and unknown values separate. A missing measurement is
unknown. Distinguish runtime usage, static schema estimates and prompt size.
Do not claim savings without matched, quality-passing evidence. Display
subscription API equivalents only on request and mark them as comparisons
that were never charged. Never collect session logs by default, relay
account credentials, or publish raw configuration, prompts or tokens.
