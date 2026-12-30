# Privacy and security

## Default data behavior

Static CLI checks operate locally. They do not create an account, send
telemetry, call a model, upload files or read browser cookies. Installing
dependencies can access a package registry. The optional SDK history replay
downloads four pinned public files. `run` and `quota` invoke Codex.

The impact comparison reads local Git objects and prints paths, hashes,
counts and statuses. MCP reports expose server and tool identifiers.
Wrapper previews can include local command paths and environment names.
Treat reports as private until reviewed. A stdio probe starts configured
programs with an inherited environment. Only opt in for trusted programs.
Backups from sync or prune can contain private text. Keep them out of Git.

`ctxwise audit` reads metadata from:

- user and project Codex configuration;
- the active `AGENTS.override.md`, `AGENTS.md`, or configured fallback chain
  from the detected project root to the current working directory;
- skill frontmatter;
- plugin manifests;
- agent definitions and MCP declaration names.

It does not read Codex session transcripts by default.

## Prompt X-Ray

`ctxwise xray` reads only the file explicitly provided by the user. Its output
contains item roles, character counts, and estimated tokens. Prompt text is not
copied into the report.

The input file itself may contain sensitive content. Keep it out of Git, delete
it according to your own retention policy, and prefer a temporary directory.

## Lockfile redaction

Before hashing, CtxWise redacts assignment values whose key resembles a token,
secret, password, API key, cookie, credential, authorization value, or private
key. Every value inside an MCP `.env` table is also redacted.

Lockfiles contain relative paths, SHA-256 hashes, byte counts, and whether a
redaction occurred. They do not contain raw file content.

Project guidance entries reflect only the active root-to-working-directory
chain and the configured project-doc byte limit. Guidance in unrelated sibling
directories is not hashed as though it were active context.

Redaction is defense in depth, not a substitute for secret scanning. Review a
lockfile before publishing it.

## Process safety

CtxWise launches Codex with `shell: false` and passes arguments as an array. The
quota client has a bounded timeout and performs read-only account RPC calls.
Use a single executable name or a path to a local program. If a name used to
resolve through an empty or relative PATH entry, specify the executable path
explicitly. On Windows, use a local drive path for custom executables.

Before using `--probe-stdio`, review the command, arguments, working directory
and environment of each server. Probes inherit the parent environment unless
the library caller supplies a base environment. The configured server can read
these values and run code with your permissions. CtxWise checks file selection
but cannot guarantee that a program is trustworthy. For an unfamiliar project,
use saved schemas or leave probing off.

## Local-operator trust boundary

CtxWise is a local CLI and library, not a network service. Filesystem roots,
output destinations, and the optional Codex executable are explicit choices of
the person already running CtxWise on that machine. Do not pass remotely supplied
values into these library options without adding an application-specific trust
boundary.

- Prompts, profiles, and model names remain separate arguments to the child
  process.
- Profile identifiers and generated filenames use strict allowlists before any
  write under the selected Codex home.
- For multi-agent inventory, specify the actual directory for each audit root.
  Linked roots are rejected. Linked entries are skipped when walking guidance,
  rules, settings and memory directories.
- Prompt-role aggregation uses a `Map` before producing the report object, so
  names such as `__proto__` are treated as data.

## Automated analysis

The [CodeQL workflow](../.github/workflows/codeql.yml) scans JavaScript/TypeScript
and GitHub Actions on pushes to `main`, pull requests targeting `main` (including
forks), and a weekly schedule. It runs the extended security suite and requests
local sources in addition to the default remote threat model. The analysis
checks out the PR merge commit without persisting credentials, installing
dependencies or running the project's build scripts.

Keep GitHub's default CodeQL setup off while this workflow is active. Default
setup excludes fork PRs and blocks uploads from advanced setup. The required
`Analyze (javascript-typescript)` job must run even for documentation-only
changes. If a first-time contributor needs approval, review the changes and
approve the workflow in GitHub before merging.

The initial scan produced one actionable prompt-role property-injection finding,
which was fixed in v0.2.1. Findings tied only to the fake Codex test process are
classified as test-only; executable and root-path findings are reviewed against
the explicit local-operator boundary above rather than silently ignored.

## Reporting a vulnerability

Use GitHub private vulnerability reporting when the repository is published.
Do not open a public issue containing credentials, prompt content, account data,
or an exploit that has not been coordinated. See [SECURITY.md](../SECURITY.md).
