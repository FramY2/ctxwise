# Context Impact

An instruction file can lose space when only its parent changes. Run a read-only
comparison against local Git objects in your repository with Node.js 22.12+.

```sh
npx @framy2/ctxwise@2 impact --base HEAD~1 --head HEAD
```

`--base` is required. `--head` defaults to `HEAD`. To isolate changes since
a branch diverged, supply the merge-base commit explicitly. The command
compares exactly the two revisions supplied and ignores uncommitted changes.

## How to read the report

The project budget is 32,768 bytes by default. Change it with `--max-bytes`.
The same budget applies to both revisions. A value of zero models disabled
project instructions and suppresses regression flags for known documents.

Each directory contributes at most one selected file in this order.

1. `AGENTS.override.md`
2. `AGENTS.md`
3. Custom filenames supplied by repeating `--fallback`, in order.

Files are read from the root toward each working directory. We compare
the root plus every directory holding a candidate in either revision.
A folder without its own instruction files inherits its parent's chain.
A changed parent can affect multiple scopes. Never sum their bytes as one
request. `changedPaths` identifies the source edits, while the before/after
document lists show which files lost visibility.

A file that loses its last visible byte is a regression. A file that goes
from entirely excluded to at least partly visible is a fix. These two changes
take precedence over the omitted byte count for that file. Otherwise, an
increase in omitted bytes is a regression and a decrease is a fix.

The check also flags newly shadowed guidance, an emptied active document
or removal of active guidance without a restored alternative. Empty and
whitespace-only placeholders under an existing override carry no guidance.
Adding text to such a hidden placeholder triggers a warning. An intentional
override can therefore need review.
A scope can contain both a regression and a fix. Simple content changes are
listed even when the file size stays constant. The report cannot infer
whether an edited instruction is still semantically equivalent.

The first omitted line is one-based. A partial line counts as omitted.
Comparisons use Git blob bytes, including any stored line endings. Working
trees with different checkouts, transformed line endings, custom root
markers, trust settings or local configuration can differ. This comparison
uses Git's root, the explicit flags and the committed files. It does not
inspect a user's Codex home, project TOML, history, skills, runtime prompts
or submodule contents. For a live directory's local settings, use
`codex-doctor --cwd <path>`. See the [Codex instruction guide](https://learn.chatgpt.com/docs/agent-configuration/agents-md).

## GitHub Actions

Use the v2 Action from GitHub. For an immutable reference, replace
`v2.4.0` with its reviewed 40-character commit ID. Inside a CtxWise checkout
you can use `./` as in [CI](../.github/workflows/ci.yml).

```yaml
name: Review instructions
on: pull_request
permissions:
  contents: read
jobs:
  context:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: FramY2/ctxwise@v2.4.0
        with:
          impact-base: ${{ github.event.pull_request.base.sha }}
          impact-head: HEAD
          impact-max-bytes: "32768"
          # Optional fallback filenames, in priority order
          # impact-fallbacks: |
          #   TEAM.md
          #   LOCAL GUIDE.md
          fail-on-regression: "false"
          check-agent-parity: "false"
          max-known-tokens: "0"
```

In a pull request checkout, `HEAD` normally corresponds to GitHub's test merge.
Both revisions must be present. The action builds its CLI in an isolated
runner directory using the selected action's source and locked dependencies.
It never uses an unpinned `npx` CLI. Network access is required for Actions
setup and npm installation. The analysis itself is local. No MCP servers
are launched.

Each check produces one result for both the exit decision and the job
summary. Impact is opt-in. Enable `fail-on-regression` after reviewing
existing overrides. The other gates remain independent. Setting
`max-known-tokens` to zero skips the budget only when no policy is present.
Use `budget-policy`, `drift-lockfile`, `drift-policy` and `sarif-file` for
project-specific checks. A failed gate does not suppress the remaining checks.

With `unknown: fail` in the budget policy, active MCP servers in `.mcp.json`
or `.cursor/mcp.json` fail the budget check from v2.4.0. Set `unknown: warn`
in the budget policy file to keep them informational. The job summary shows how many
sources were not measured.

## Reproduce the two examples

`npx @framy2/ctxwise@2 demo` runs the example in memory after installation.
For a Git-backed replay, run `npm ci` and `npm run demo:impact` in a CtxWise checkout. A temporary
repository contains two services with 1,536 and 900 bytes of local guidance.
The root grows from 30,720 to 31,744 bytes. Billing loses 512 bytes and
search still fits. The [interactive version](impact.html) lets you change
the size of this synthetic edit.

`npm run demo:impact -- --sdk` makes four read-only HTTPS requests for
public root files from the OpenAI Agents SDK for Python. The [replay
script](../scripts/replay-impact.mjs) enforces pinned lengths and SHA-256
hashes. The historical comparison runs entirely in memory. Add `--json` for structured
output. In the SDK report, the revision labels identify the upstream
documents used for the replay. Only `AGENTS.md` is modeled.

| Comparison                                                                                                      |       Root size | Omitted at 32 KiB | First affected line |
| --------------------------------------------------------------------------------------------------------------- | --------------: | ----------------: | ------------------- |
| [August change](https://github.com/openai/openai-agents-python/commit/1816d2e9f93a0d7265094ec3c9c6c312ae5c3aff) | 32,384 → 34,566 |         0 → 1,798 | 296 after           |
| [November fix](https://github.com/openai/openai-agents-python/pull/5565)                                        | 38,241 → 16,627 |         5,473 → 0 | 185 before          |

Credit to [PranavMishra28 for reporting the November case](https://github.com/openai/openai-agents-python/issues/5550)
and the SDK maintainers for fixing it. CtxWise reproduced the case later.
Codex has also [added a truncation warning](https://github.com/openai/codex/pull/59445).
The PR comparison is useful before anyone starts a session.

## Limits and failure behavior

- `--json` and `--markdown` are mutually exclusive. Human-readable reports
  show up to 40 affected scopes and about 64 KiB. JSON keeps all supported
  entries. Reports contain relative paths and commit IDs. Check these before sharing.
- Selected symbolic links, invalid UTF-8, NUL-containing files, missing blobs
  and documents larger than 1 MiB make the affected comparison unknown.
  Unsafe paths are skipped and mark coverage unknown.
- The command fails rather than silently truncating a Git listing over
  16 MiB, more than 2,048 guidance entries per tree, paths deeper than 64
  parts, over 16 MiB of unique eligible blobs, or an oversized comparison.
- A successful inspection exits 0. With `--fail-on-regression`, an observed
  regression or incomplete coverage exits 2. Invalid inputs, unavailable
  history or resource-limit errors exit 1.
