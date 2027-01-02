# CtxWise

**See which Codex instructions a pull request would cut off.** CtxWise compares
two Git revisions, checks nested `AGENTS.md` files and tells you where the
first omitted line falls. It also checks MCP tool availability, instruction
budgets and configuration changes for Codex, Claude Code and Cursor.

[![CI](https://github.com/FramY2/ctxwise/actions/workflows/ci.yml/badge.svg)](https://github.com/FramY2/ctxwise/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40framy2%2Fctxwise)](https://www.npmjs.com/package/@framy2/ctxwise)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

![Synthetic example. Adding 1,024 bytes to the root file excludes 512 bytes from an unchanged billing file.](docs/impact-preview.png)

## Try it in a minute

With Node.js 22.12 or later, run this from any directory.

```sh
npx @framy2/ctxwise@2 demo
```

Look for **1 regression**. Adding 1,024 bytes to the root file leaves
512 bytes of `services/billing/AGENTS.md` out of the default budget.
The entire `services/search` file still fits. The first run can download the
package. The example runs in memory without reading your project or calling
a model. [Change the size in your browser](https://framy2.github.io/ctxwise/impact.html).

Upgrading from 1.x? Read the [migration notes](CHANGELOG.md#migration)
for Node.js, MCP report changes, sync behavior and GitHub Actions.

## Review a change

From a Git repository with at least two commits, compare the last change
or check a branch against a local copy of `origin/main`.

```sh
npx @framy2/ctxwise@2 impact --base HEAD~1 --head HEAD
npx @framy2/ctxwise@2 impact --base origin/main --markdown --fail-on-regression
```

The comparison uses committed Git bytes. Uncommitted edits and personal
configuration stay out of it. One scope represents the root or a directory
with a recognized instruction file in either revision. The report includes
unchanged nested files that inherit a changed parent. Review overrides and
intentional deletions before enabling blocking mode.

- Set `--max-bytes` to match your team's shared project budget. The default is
  32,768 bytes. Repeat `--fallback TEAM_GUIDE.md` for custom names.
- Use `--json` for the full report, or `--markdown` for a bounded summary.
- With `--fail-on-regression`, new omissions, lost or newly shadowed guidance
  and incomplete coverage exit 2. Invalid inputs and missing revisions exit 1.

[Method, edge cases and GitHub Actions](docs/impact.md) ·
[How Codex discovers instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md)

### A public example

[Watch the 30-second replay](https://framy2.github.io/ctxwise/ctxwise-impact.mp4) · [Explore the byte budget](https://framy2.github.io/ctxwise/impact.html)

In the OpenAI Agents SDK for Python, a [2,182-byte change](https://github.com/openai/openai-agents-python/commit/1816d2e9f93a0d7265094ec3c9c6c312ae5c3aff)
took the root instructions past the default limit. Before the
[November fix](https://github.com/openai/openai-agents-python/pull/5565),
the cutoff fell on line 185 and the testing section began on line 187.
The maintainers brought the file down to 16,627 bytes.

From a CtxWise checkout, run `npm ci` and `npm run demo:impact` to replay the
synthetic example in a temporary Git repository. Then run
`npm run demo:impact -- --sdk` to fetch four public, SHA-256-checked
instruction files from GitHub and replay both changes locally. This is an
independent retrospective. It measures the root document under one explicit
limit. It makes no claim about model behavior or adoption by OpenAI.
[Source issue and original report](https://github.com/openai/openai-agents-python/issues/5550)

## Keep the recovery tool

A shorter MCP catalog can remove a tool your team only needs during recovery.
Compare complete, saved `tools/list` responses locally before changing a server.
Run these examples from the CtxWise checkout after `npm ci` and `npm run build`.

```sh
# Expected failure (exit 2). The reduced catalog has dropped restore.
node dist/cli.js mcp-compare examples/mcp/before.json examples/mcp/without-restore.json --must-keep restore

# Pass. The debug tool is gone and restore remains available.
node dist/cli.js mcp-compare examples/mcp/before.json examples/mcp/after.json --must-keep backup/restore
```

This check verifies tool identities. It cannot prove schema compatibility,
permissions or successful execution. [Manifest formats and safe previews](docs/mcp-review.md)

## Work locally

After `npm run build`, use `node dist/cli.js` followed by a command below.
Run `--help` on any command for the full list of flags.

| Goal                             | Start with                                                | What to expect                                                                                |
| -------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Inspect current instructions     | `codex-doctor --cwd .`                                    | Active chain, overrides and truncation                                                        |
| Rank known context               | `snapshot` or `audit --json`                              | Guidance, discovery metadata and unknown surfaces                                             |
| Compare agents                   | `agents`                                                  | Codex, Claude Code and Cursor estimates and root-file parity                                  |
| Preview a sync                   | `sync --dry-run --cursor`                                 | Planned targets and conflicts. Choose `--from agents` or `--from claude` for divergent writes |
| Inspect MCP definitions          | `mcp-xray --schema-file examples/mcp/before.json`         | Estimated catalog sizes and coverage                                                          |
| Generate a configuration preview | `mcp-wrap --format toml`                                  | Reviewable project entries for [MCP Diet](https://github.com/FramY2/mcp-diet)                 |
| Preview server removal           | `mcp-prune --disable demo --dry-run`                      | Targeted configuration changes                                                                |
| Check context files              | `shield --fail-on-risk`                                   | Static findings, optional SARIF, no guarantee every risk is caught                            |
| Check a budget                   | `budget --agent codex --max-known-tokens 4000`            | Estimated known tokens. Add `--fail-on-exceed` for CI                                         |
| Inspect stack presets            | `preset`                                                  | [26 budget templates](presets). Applying a preset or running `init` can write project files   |
| Track configuration              | `lock --all-agents` then `drift --fail-on-drift`          | Creates a redacted baseline, then compares it against local files                             |
| Inspect a profile or prompt      | `profile policy.yaml --dry-run`, `map`, `xray input.json` | Generated TOML, Mermaid map or a prompt-size estimate                                         |
| Review reported usage            | `receipt usage.jsonl --model MODEL_ID`                    | Counters from an explicitly supplied Codex result                                             |
| Query or run Codex               | `quota`, `run --receipt "task"`                           | Starts Codex. A real task can consume quota or incur charges                                  |

### Nuxt 3 and Vue 3 starter files

Try the [Nuxt preset](presets/nuxt-vue.yaml) in a new directory. The first
command can overwrite an existing budget and guides. The second checks the
same directory without editing the project.

```sh
npx @framy2/ctxwise@2.4.0 preset nuxt-vue --with-guidance --project ./nuxt-demo
npx @framy2/ctxwise@2.4.0 budget --project ./nuxt-demo --fail-on-exceed
```

Inside `nuxt-demo`, choose which project instructions to include.

- `budget --project .` sets the app as the project root and loads its policy.
  Parent project instructions stay out of the estimate. User-level sources
  still follow the usual home settings.
- `budget --agent codex --policy ./ctxwise.budget.yaml` uses the app's limits
  while keeping root detection. If the Git root is above the app, Codex
  guidance from that root through the app counts. For example, 10 parent
  tokens and 5 app tokens exceed a limit of 12 only when both are included.

Bare `budget` looks for the policy at the detected root. If the policy seems
missing, check the project path first. From a subdirectory, `init` and
`preset` stop before replacing files in a parent project they detected.
Earlier versions could overwrite the parent's budget and instructions.

The budget allows 2,600 known startup tokens and 950 per contributor.
Unknown measurements trigger warnings. Both `AGENTS.md` and `CLAUDE.md` cover
typed Vue components, hydration, request-scoped state, private Nitro settings
and project checks. For example, the guides explain how to check for duplicate
requests on a hard reload. Omit `--with-guidance` to write only `ctxwise.budget.yaml`.

### Tauri v2 starter files

For a Rust and TypeScript desktop app, try the [Tauri preset](presets/tauri-rust.yaml)
in a new directory. Using an existing directory can overwrite files.

```sh
npx @framy2/ctxwise@2.4.0 preset tauri-rust --with-guidance --project ./tauri-demo
```

The preset sets a budget of 2,800 known startup tokens and 1,000 per contributor.
It writes matching `AGENTS.md` and `CLAUDE.md` guides for typed IPC, capabilities,
state management and tests. Omit `--with-guidance` to write only `ctxwise.budget.yaml`.

### MCP servers in budget checks

The default `budget --agent all` uses the largest known startup estimate
across agents. Each active server declared in `.mcp.json` or
`.cursor/mcp.json` adds an unmeasured schema for its client. Recommendations,
absent files, empty server maps and disabled entries add none.

Both files can start with a UTF-8 BOM. An empty JSON object is a valid
empty inventory. A blank file, malformed JSON, invalid UTF-8 or a file
without a valid server map adds one unknown configuration to `unknownSurfaces.configProfileSources`.
Recognized servers in a partial inventory still count separately in
`unknownSurfaces.mcpToolSchemaSurfaces`. Run `agents --json` to find files
whose `mcpInventoryStatus` is `unknown` or `partial`. Only `disabled` and
`enabled` on a server entry are read. A server turned off in client settings
still counts.

The [mcp-server-dev preset](presets/mcp-server-dev.yaml) sets `unknown: fail`.
With its policy loaded, `budget --fail-on-exceed` can exit 2 where 2.3.0
exited 0, even below both numeric limits. Without `--fail-on-exceed`, a
blocking finding still appears in the report and the command exits 0.
`--unknown warn` keeps these findings informational. For the GitHub Action,
set `unknown: warn` in the policy file.

### Safety and evidence

- `preset` and `init` check for existing targets before
  writing to an automatically detected parent directory. Running from the
  project root or passing `--project` can still replace files.
- Start with read-only checks. `sync --dry-run` makes no changes. Actual
  replacements create private, non-clobbering backups. Each replacement is
  atomic on its own. `--compress` can change Markdown, so review the result.
- `mcp-xray` and `mcp-prune` only launch configured programs with the explicit
  `--probe-stdio` flag. Use it only with trusted commands. Wrapper previews
  may contain project details. Review them locally.
- Tool-schema and startup counts are estimates. Unknown coverage stays
  unknown. Runtime token counts are exact only when provided by the runtime.
  Subscription API equivalents are optional comparisons, never charges.
- [Agent Wire Tap](https://github.com/FramY2/agent-wire-tap) supports offline
  replay. Its live `--passthrough` mode forwards real requests and can incur
  charges.

[Privacy](docs/privacy-security.md) · [Cost semantics](docs/cost-semantics.md) ·
[Architecture](docs/architecture.md) · [Lean profile tutorial](docs/tutorials/lean-profile.md)

## Integrations

- [GitHub Action](docs/impact.md#github-actions) builds the CLI from the selected
  checkout and pinned dependency lock. Each enabled check runs once.
- [Codex plugin](docs/codex-plugin.md) contains one explicitly invoked skill.
  The CLI is installed separately. No background hooks.
- [VS Code and Cursor](editors/vscode) show local file estimates and offer
  review commands.
- For Claude Code, use `/plugin marketplace add FramY2/ctxwise` and
  `/plugin install ctxwise@ctxwise`. Use the matching 2.x CLI.

## Evidence and contributions

The [August 2026 microbenchmark](docs/evaluation-plan.md) measured 29.1% fewer
aggregate turn tokens on ten matched inspection tasks. A second maintainer
run measured 28.5% on nine valid pairs. These runs changed 104 skills and
two MCP servers together. They do not establish savings on implementation
tasks, current client versions, or your repository.

The [maintenance benchmark](benchmarks/maintenance/README.md) separates
historical regression tests from future model trials. Independent reproductions
and failures are welcome.

Have a nested layout that produced a surprising result? Share a minimal
synthetic tree, the budget and expected included byte counts in a
[bug report](https://github.com/FramY2/ctxwise/issues/new/choose). Keep
credentials, raw configuration and private prompts out of reports.

[Contributor guide](CONTRIBUTING.md) · [Open issues](https://github.com/FramY2/ctxwise/issues) ·
[Changelog](CHANGELOG.md) · [Apache 2.0](LICENSE) · [Notice](NOTICE)
