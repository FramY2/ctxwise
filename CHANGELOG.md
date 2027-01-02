# Changelog

All notable changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and semantic versioning.

## [Unreleased]

## [2.4.0] - 2027-01-02

### Changed

- **Stricter CI results with `unknown: fail`.** `budget` now counts MCP
  servers declared in `.mcp.json` and `.cursor/mcp.json` as unmeasured
  schemas. The `mcp-server-dev` preset sets this policy, so
  `budget --fail-on-exceed` can exit 2 where 2.3.0 exited 0. Pass
  `--unknown warn` to keep these findings informational. The GitHub Action
  always enforces the policy and fails the job, so set `unknown: warn` in the
  policy file there. Known token estimates stay the same.
- `agents --json` adds `mcpInventoryStatus` to `.mcp.json` and
  `.cursor/mcp.json` when the server list is `unknown` or `partial`.
  `mcpServers` is absent when the list is unknown.
- The GitHub Action budget summary shows how many sources were not measured.

### Fixed

- From a subdirectory, `init` and `preset` no longer replace files in an
  automatically detected parent project. If a target already exists, they
  leave the parent unchanged and ask for `--project`. Earlier versions could overwrite the parent's
  budget, `AGENTS.md` and `CLAUDE.md`.
- When no budget policy is found, `budget` points to `--project` instead of
  suggesting `ctxwise init`.
- `agents` and `budget` read `.mcp.json` and `.cursor/mcp.json` files that
  start with a UTF-8 BOM. A blank or malformed file, invalid UTF-8 or a
  missing server map counts as one unknown configuration instead of an empty
  server list.

## [2.3.0] - 2026-12-30

### Added

- The new `nuxt-vue` preset sets a context budget for Nuxt 3, Vue 3 and
  TypeScript. Add `--with-guidance` for starter guides covering typed
  components, hydration, request-scoped state, private Nitro configuration
  and project checks. Thanks to @Pybsama for
  [#89](https://github.com/FramY2/ctxwise/pull/89).

### Fixed

- Pull requests from forks now run both CodeQL analyses directly, so the
  required JavaScript/TypeScript check can complete on external contributions
  ([#90](https://github.com/FramY2/ctxwise/pull/90)).

## [2.2.0] - 2026-12-25

### Added

- `ctxwise preset tauri-rust --with-guidance` writes a context budget and starter
  guides for Tauri v2 apps with Rust and TypeScript. Thanks to @jeremyjpj0916
  for [#85](https://github.com/FramY2/ctxwise/pull/85).

### Security

- Check local executables before starting Codex and opt-in MCP probes. Bare
  names use absolute search directories. Keep command arguments separate and
  isolate environment keys when combining probe settings.
- Check audit paths against their selected roots and skip redirected entries
  during multi-agent inventory.
- Limit repeated scanning in Shield and lockfile redaction. Avoid including
  credential-bearing Git URLs in package warnings.

### Changed

- Live MCP probes without an explicit working directory now start in the
  selected project directory. Check relative server paths when upgrading.
- Updated the TypeScript compiler and development tools. Runtime dependencies
  are unchanged.

## [2.1.1] - 2026-12-22

### Fixed

- MCP X-Ray reports the installed CtxWise version when it connects to a server.
  It previously identified itself as 1.0.0.

## [2.1.0] - 2026-12-18

### Added

- `android-compose` stack preset for Kotlin, Jetpack Compose, and Hilt with
  guidance for screen state, dependency injection, and UI testing.
  Thanks to @Pybsama for [#78](https://github.com/FramY2/ctxwise/pull/78).

## [2.0.0] - 2026-12-15

This release raises the minimum Node.js version to 22.12.0 and
changes the MCP report contract. Review the migration notes before upgrading.

### Added

- [Context Impact](docs/impact.md) compares two committed Git trees for
  Codex instruction loss, including unchanged nested files. The Action
  accepts an optional baseline and can block new regressions.
- Offline [MCP comparison](docs/mcp-review.md) supports required tools and
  named snapshots. `mcp-wrap` previews MCP Diet 0.3.1 in JSON or Codex TOML.
- In-memory `ctxwise demo`, an interactive example, a reproducible SDK history replay and an offline
  [maintenance benchmark](benchmarks/maintenance/README.md).

### Changed

- The Action builds the selected source against its dependency lock. Checks
  and their summaries now use the same execution. CI covers Node 22, 24 and 26.
- `agents` and `budget` share Codex discovery estimates. The editor and
  browser explain the assumptions behind their estimates.
- The account client waits for initialization, distinguishes RPC errors
  from timeouts and lets local servers shut down on EOF.

### Migration

- MCP reports now expose only declaration metadata. Missing totals are
  null. Use `coverage` and `observations` before comparing measurements.
- For Codex audits, select a dedicated local home directory. If the home
  itself is a symlink or junction, supply its real target directly. The
  audit skips linked configuration files.
- Preview `sync --dry-run` first. Divergent contents require an explicit
  `--from`. Replacements create exclusive backups. Markdown compaction
  preserves comments and scopes duplicate removal to adjacent list items.
- Upgrade the CLI and the explicitly invoked plugin together. Previous
  versions of the Action do not recognize the new impact inputs.
- The v1.6.0 Action invokes an unversioned CLI through `npx` and may pick up
  2.x. Use `FramY2/ctxwise@v2.0.0` for the source-built Action. To keep the
  old CLI, invoke `npx --yes @framy2/ctxwise@1.6.0` directly with your flags.

## [1.6.0] - 2026-11-29

### Added

- **2 new community-contributed stack budget presets** (bringing the built-in catalog to 23 presets):
  - `react-router-v7` (React Router v7 + TypeScript + Vite) — contributed by [@ferronatin](https://github.com/ferronatin) in [#73](https://github.com/FramY2/ctxwise/pull/73).
  - `spring-boot-java` (Java 21 + Spring Boot 3 + JPA, with dedicated unit tests) — contributed by [@Arniedude5342](https://github.com/Arniedude5342) in [#74](https://github.com/FramY2/ctxwise/pull/74).

### Changed

- Updated `README.md` to list all 23 built-in presets and link directly to current open `good first issue` preset issues.
- Updated `@types/node` to `26.6.11`, and `vitest` / `@vitest/coverage-v8` to `5.1.2` ([#75](https://github.com/FramY2/ctxwise/pull/75)).
- Bumped `@framy2/ctxwise`, `ctxwise-vscode`, Claude Code / Codex plugin manifests, and web calculator version pills to `v1.6.0`.

## [1.5.0] - 2026-11-22

### Added

- **3 new community-contributed stack budget presets** (bringing the built-in catalog to 21 presets):
  - `nestjs-prisma` (NestJS + Prisma + TypeScript) — contributed by [@emreocell](https://github.com/emreocell) in [#65](https://github.com/FramY2/ctxwise/pull/65).
  - `angular-standalone` (Angular 19 + Standalone Components + Signals) — contributed by [@emreocell](https://github.com/emreocell) in [#66](https://github.com/FramY2/ctxwise/pull/66).
  - `swift-swiftui` (Swift 6 + SwiftUI + SwiftData) — contributed by [@jamesyshd19-cmyk](https://github.com/jamesyshd19-cmyk) in [#67](https://github.com/FramY2/ctxwise/pull/67).

### Changed

- Updated `vitest` and `@vitest/coverage-v8` to `5.1.1` ([#68](https://github.com/FramY2/ctxwise/pull/68)).
- Bumped `@framy2/ctxwise`, `ctxwise-vscode`, Claude Code / Codex plugin manifests, and web calculator version pills to `v1.5.0`.

## [1.4.0] - 2026-11-19

### Added

- **6 new community-contributed stack budget presets** (bringing the built-in catalog to 18 presets):
  - `dotnet-aspnetcore` (.NET 9 + ASP.NET Core + EF Core) — contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#55](https://github.com/FramY2/ctxwise/pull/55).
  - `kotlin-spring-boot` (Kotlin + Spring Boot 3 + Gradle) — contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#56](https://github.com/FramY2/ctxwise/pull/56).
  - `cloudflare-workers-hono` (Cloudflare Workers + Hono + Wrangler) — contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#57](https://github.com/FramY2/ctxwise/pull/57).
  - `astro-content` (Astro 5 + Content Layer + TypeScript) — contributed by [@Golden007-prog](https://github.com/Golden007-prog) in [#58](https://github.com/FramY2/ctxwise/pull/58).
  - `elixir-phoenix-liveview` (Elixir + Phoenix 1.8 + LiveView) — contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#59](https://github.com/FramY2/ctxwise/pull/59).
  - `laravel-inertia` (Laravel 11 + Inertia.js + PHP 8.3) — contributed by [@sarankumar1325](https://github.com/sarankumar1325) in [#60](https://github.com/FramY2/ctxwise/pull/60).

### Changed

- Updated `commander` to `15.1.0` ([#54](https://github.com/FramY2/ctxwise/pull/54)) and `prettier` to `3.10.1` ([#53](https://github.com/FramY2/ctxwise/pull/53)).
- Bumped `@framy2/ctxwise`, `ctxwise-vscode`, Claude Code / Codex plugin manifests, and web calculator version pills to `v1.4.0`.

## [1.3.0] - 2026-11-14

### Added

- **Fail-closed Drift Policy (`ctxwise drift --policy`) — Fixes [#4](https://github.com/FramY2/ctxwise/issues/4)**:
  - Versioned YAML drift policy (`version: 1`, see [examples/ctxwise.drift.yaml](examples/ctxwise.drift.yaml) and [ADR 0001](docs/adr/0001-fail-closed-drift-policy.md)) with deterministic rule precedence (`deny` > `warn` > `allow` > `unmatched`), symmetric numeric bounds (`maxAdded`, `maxRemoved`, `maxChanged`, `maxBytesDelta`), and ReDoS-free segment-level glob matching (`matchDriftGlob`) rejecting traversal or backslash paths.
  - Unmatched drift events fail closed in CI (`--fail-on-drift` exits with status `2`), while omitting `--policy` preserves full backward compatibility with v1.2.0 behavior.
  - Added `drift-policy` input to [action.yml](action.yml) to wire fail-closed drift policies directly into GitHub Actions.
- **Multi-Agent Lockfile Protection (`ctxwise lock --all-agents`)**:
  - Opt-in `--all-agents` flag on `ctxwise lock` and `ctxwise drift` (persisted via `CapabilityLock.includeMultiAgent`) deterministically discovers and canonicalizes `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `CLAUDE.md`, `.claude/CLAUDE.md`, `.claude/rules/**/*.md`, and `.cursorrules`.
  - Secret-safe JSON canonicalization redacts `env` values, credential keys, and `Bearer`/`Basic` tokens before hashing while preserving `hooks`, `disableAllHooks`, `permissions`, and MCP server definitions so tampering is caught immediately without leaking secrets.
- **MCP Diet Wrapper Snippet Generator (`generateMcpDietWrapperSnippet`)**:
  - Exported `generateMcpDietWrapperSnippet(declarations, options?)` from `src/mcp-xray.ts` to emit ready-to-paste `.mcp.json` / `.vscode/mcp.json` entries routing stdio servers through `npx -y @framy2/mcp-diet@0.2.0 --max-desc <N> --max-result-kb <KB> --redact-secrets [--read-only] -- <cmd> <args...>`, skipping HTTP/SSE, unknown-transport, and already-wrapped `mcp-diet` servers while preserving `env` and `cwd`.
- **Interactive Browser Shield & Auto-Fix Panel (`docs/index.html`)**:
  - Browser Shield now flags unpinned `npx`/`bunx`/`pnpx`/`pnpm dlx`/`yarn dlx` runners (missing `@x.y.z` semver pin) and inline `Authorization`/`Bearer`/`x-api-key`/`api-key`/`x-auth-token` header secrets (ignoring `${VAR}` / `$VAR` env references).
  - Added an interactive **Auto-Fix: `@framy2/mcp-diet` Wrapper & `agent-wire-tap` CI Command** panel below Browser Shield results with `--read-only` toggle and 1-click Copy buttons for wrapped `.mcp.json` / `.vscode/mcp.json` (`@framy2/mcp-diet@0.2.0`) and `npx @framy2/agent-wire-tap@0.3.0 --passthrough --assert-tools-sorted --assert-cache-breakpoint-covers-tools --assert-no-prefix-divergence -- claude -p "healthcheck"`.

### Changed

- Bumped `@framy2/ctxwise`, `ctxwise-vscode`, Claude Code / Codex plugin manifests, and web calculator version pills to `v1.3.0`; updated ecosystem links and defaults to [`@framy2/mcp-diet` v0.2.0](https://github.com/FramY2/mcp-diet) and [`@framy2/agent-wire-tap` v0.3.0](https://github.com/FramY2/agent-wire-tap).
- Included `examples/ctxwise.drift.yaml` in the published npm package `files` list.

## [1.2.0] - 2026-11-11

### Added

- **Multi-agent `ctxwise budget`**: budgets now include Claude Code (`CLAUDE.md`, `.claude/rules/`, `.claude/skills`, `.claude/commands`, `.mcp.json`) and Cursor (`.cursorrules`, `.cursor/rules/`) startup files instead of reporting `0` tokens on non-Codex repositories. The default `--agent all` applies the limit to the heaviest single agent session (a synced `CLAUDE.md` + `AGENTS.md` pair is never double-counted); `--agent codex|claude|cursor` budgets one agent. JSON output adds `agent` and an `agentBreakdown`. User-level Claude files are included only with `--claude-home` or `CLAUDE_CONFIG_DIR`.
- **`ctxwise.budget.yaml` auto-discovery**: `ctxwise budget` loads `<project>/ctxwise.budget.yaml` (written by `ctxwise init` / `ctxwise preset`) when neither `--policy` nor an inline limit is passed.
- **`ctxwise agents --fail-on-divergence`**: exits `1` when `CLAUDE.md` and `AGENTS.md` have diverged.
- **GitHub Action**: new `budget-policy` input with automatic `./ctxwise.budget.yaml` detection, `check-agent-parity` now runs `agents --fail-on-divergence`, a Markdown job summary (shield status, per-agent token breakdown, budget status) is appended to `$GITHUB_STEP_SUMMARY`, and inputs are passed through environment variables instead of being interpolated into shell scripts.
- **Claude Code plugin manifests**: `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (`/plugin marketplace add FramY2/ctxwise`).
- **MCP discovery across editors**: `.cursor/mcp.json` and `.vscode/mcp.json` (VS Code's top-level `"servers"` key) in `mcp-xray`, `mcp-prune`, `shield`, and the browser calculator; `.claude/rules/*.md` in the multi-agent audit; `unpinned-mcp-exec` shield finding for MCP servers launched from unpinned or `@latest` packages.

### Changed

- **Pricing catalog `2026-11-11`** (`data/pricing-2026-11-11.json`, now the default; `data/pricing-2026-08-08.json` stays available through `--pricing`): adds `claude-opus-4-8`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-4-5`, `claude-haiku-5-5`, `gpt-6-astra`, and `gpt-6.1-terra`; corrects `claude-opus-4-7` to `$5 / $0.50 / $25`, `gpt-6.1-sol` to `$2 / $0.10 / $10`, `gpt-6-terra` to `$1 / $0.05 / $5`, and `gpt-6-luna` to `$0.10 / $0.01 / $0.50` per 1M input / cached input / output tokens. The short `opus`, `sonnet`, and `haiku` aliases now resolve to the 5.5 generation. Credit rates for models without a published credit price are derived from the family ratio and labeled estimated.
- **Browser calculator** (`docs/index.html`): pricing presets match the 2026-11-11 catalog (fixing a 100x `GPT-6-Luna` input price) and pasted `.vscode/mcp.json` files are parsed.
- Internal launch and outreach notes were removed from the public `docs/` tree.

### Fixed

- The `--version` E2E test now has an explicit timeout so cold Windows runs no longer flake at Vitest's 5 s default.

## [1.1.1] - 2026-11-08

### Added

- **Claude Code Mid-Session Hook Bypass & Guard Protection Audit (`ctxwise shield`, `ctxwise agents`, & VS Code Extension)**:
  - Flags `"disableAllHooks": true` (`claude-settings-disable-all-hooks`, `severity: "high"`) in `.claude/settings.local.json`, `.claude/settings.json`, and `~/.claude/settings.json`, catching mid-session hot-reload neutralization of `PreToolUse` MCP connector guards (`anthropics/claude-code#106225`).
  - Detects `PreToolUse` MCP guard hooks or connector restrictions (`disableClaudeAiConnectors` / `deniedMcpServers`) that are not protected by `"Edit(.claude/**)"` and `"Write(.claude/**)"` in `permissions.deny` (`claude-settings-unprotected-hook-guard`), with cross-file resolution across `.claude/settings.json` and `.claude/settings.local.json`.
  - Adds `--strict` to `ctxwise shield` (`ctxwise shield --strict`) so CI gates fail on any security or config-hygiene finding (including medium/low warnings) alongside `--fail-on-risk` and `--sarif`.

## [1.1.0] - 2026-10-31

### Added

- **Claude Code Settings & Connector Hygiene Audit (`ctxwise agents` & `ctxwise shield`)**:
  - Inspects `.claude/settings.json`, `.claude/settings.local.json`, and `~/.claude/settings.json` for misplaced `"mcpServers"` blocks (which Claude Code's `update-config` validator rejects in a `+141k`-token retry loop per `anthropics/claude-code#105885`; MCP servers belong in `.mcp.json` or `~/.claude.json`).
  - Surfaces `"disableClaudeAiConnectors": true` and `deniedMcpServers` configuration status (per `anthropics/claude-code#106225`).
  - Discovers and inventories Claude Code project auto-memory files (`~/.claude/projects/<project-slug>/memory/*.md`) alongside `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, and `.github/copilot-instructions.md`.
- **5-Hour (`primary`) + Weekly (`secondary`) Quota Windows (`ctxwise quota`)**:
  - Extracts both `limits.primary` and `limits.secondary` in `quotaFromResult` / `AccountSnapshot` so `ctxwise quota` displays both the 5-hour and weekly rate-limit windows cleanly while retaining backwards compatibility.
- **Updated Model Pricing Catalog (`data/pricing-2026-08-08.json` & `src/receipt.ts`)**:
  - Adds `gpt-6.1-sol`, `gpt-6-terra`, `gpt-6-luna`, `claude-sonnet-4-6`, and `claude-opus-4-7` (plus aliases and dated snapshot suffix normalization) so `ctxwise receipt` and `ctxwise run --receipt` price current models accurately.
- **SARIF 2.1.0 Output for `ctxwise shield` (`--sarif <file>`)**:
  - Emits valid SARIF 2.1.0 JSON for secret, prompt-injection, Trojan Unicode, and config-hygiene findings so `uses: FramY2/ctxwise@v1` integrates directly with GitHub Code Scanning.

## [1.0.3] - 2026-10-30

### Added

- **CLI Parity for `codex-doctor`, `mcp-prune`, and `init --preset sveltekit-typescript`**:
  - Registered `ctxwise codex-doctor` (`src/codex-doctor.ts`) to audit hierarchical `AGENTS.override.md` / `AGENTS.md` instruction chains against OpenAI Codex CLI's `32,768`-byte (`project_doc_max_bytes`) truncation boundary, detect empty override shadowing, and validate user/project `config.toml`.
  - Registered `ctxwise mcp-prune` (`src/mcp-xray.ts`) to inspect or disable high-weight MCP servers (`--disable <server,...>`) across `.mcp.json` and `.codex/config.toml` with `--dry-run`, `--json`, automatic `.bak` backups, and quoted TOML key support.
  - Added `ctxwise init` (`--preset sveltekit-typescript` and stack aliases) and top-level `skills/ctxwise/SKILL.md`.
- **Claude & Codex Config Resolution**:
  - Updated `--claude-home` / `CLAUDE_CONFIG_DIR` resolution in `mcp-xray`, `mcp-prune`, and `agents` to locate `.claude.json` and `CLAUDE.md` whether passed as `~` or `~/.claude`.
  - Updated `.agents/plugins/marketplace.json` authentication policy to `ON_USE`.

## [1.0.2] - 2026-10-24

### Fixed

- **Security Shield (`ctxwise shield`)**:
  - Detects and masks generic credentials in JSON env blocks (trailing commas, inline braces) and shell `export` statements (`fe554c4`).
  - Expands credential suffix coverage (`TOKEN`, `SECRET`, `_PWD`, `PASSPHRASE`, `ACCESS_KEY`, `_KEY`), URI userinfo passwords (`://user:pass@`), and `AccountKey=` connection strings while avoiding false positives on bare `PWD=/path` working directories, credential-free DSNs (`postgres://localhost:5432/mydb`), and `your-...-here` placeholders.
  - Advances floating `v1` tag to `v1.0.2` so `uses: FramY2/ctxwise@v1` includes all latest `shield` rules.

## [1.0.1] - 2026-10-21

### Fixed

- **Security Shield (`ctxwise shield`)**:
  - Redacts captured values of `generic-env-secret` findings inside `maskSnippet` so detected credentials are never printed in plaintext in CI logs.
  - Detects both quoted and unquoted credential assignments (including symbols such as `@ . : $ ! % ^ & * ~`) and ignores trailing inline comments.
  - Evaluates `isPlaceholderSecret` against the captured credential value rather than the full line so real keys accompanied by inline comments containing words like `example` or `fake` are never bypassed.

## [1.0.0] - 2026-10-15

### Added

- **Multi-Agent Context Engine (`ctxwise agents` & `ctxwise sync`)**: native context surface audit, parity detection, and lossless markdown compression ("Token Diet") across **Claude Code** (`CLAUDE.md`, `.claude/`, `.mcp.json`), **OpenAI Codex** (`AGENTS.md`, `.codex/`), and **Cursor** (`.cursor/rules/`).
- **OpenAI Codex 32 KiB Doctor (`ctxwise codex-doctor`)**: audits hierarchical `AGENTS.override.md` and `AGENTS.md` instruction chains against OpenAI Codex CLI's `32,768`-byte (`project_doc_max_bytes`) truncation limit and validates `.codex/config.toml`.
- **MCP Schema Token Profiler & Tree-Shaker (`ctxwise mcp-xray` & `ctxwise mcp-prune`)**: discovers MCP servers across `.mcp.json`, `~/.claude.json`, and Codex `config.toml`, analyzes `tools/list` schemas offline or via live stdio JSON-RPC probing (`--probe-stdio`), and prunes unused bloated tool schemas with automatic `.bak` backups.
- **Context Security Firewall (`ctxwise shield`)**: scans active agent context files for hardcoded API keys (Anthropic, OpenAI, GitHub, AWS, private keys), prompt-injection overrides, covert HTML comments, and hidden Trojan Source Unicode characters (`--fail-on-risk`).
- **Community Stack Presets (`ctxwise preset` & `presets/*.yaml`)**: ships curated token-budget and guidance presets for Next.js, Python FastAPI, Rust, Go, MCP Server development, and Turborepo monorepos.
- **GitHub Composite Action (`action.yml`)**: one-line CI integration (`uses: FramY2/ctxwise@v1`) for automated secret/injection scanning, multi-agent parity checks, and startup token budget gates on Pull Requests.

## [0.5.0] - 2026-09-28

### Added

- Added `ctxwise budget`: a local, strict-YAML or command-line context budget
  guard for estimated known startup tokens and the largest known contributor.
- Added an opt-in CI exit status, reviewable policy example, and unit/process
  coverage for limits, unmeasured surfaces, stable output, and privacy bounds.

### Changed

- Unmeasured config/profile and MCP tool-schema surfaces can be made blocking
  only with explicit `unknown: fail`; the default continues to warn without
  treating them as zero.
- Audit errors produce blocking findings instead of approving an incomplete
  budget; programmatic limits receive the same validation as YAML policies.
- Updated the four pending Dependabot groups together, including Vitest 5.

## [0.4.0] - 2026-08-26

### Added

- Added `ctxwise snapshot`, a one-command, local-only context health check that
  ranks known startup contributors, preserves unmeasured surfaces as unknown,
  and recommends safe next actions without changing Codex configuration.
- Added unit and process-level regression coverage for ranking, evidence labels,
  privacy-safe output, and the no-model-call workflow.

### Changed

- Updated the README and plugin starter prompt around immediate context
  visibility rather than asking new users to begin with a benchmark.
- Updated Vitest and its V8 coverage provider to 4.1.11.

## [0.3.2] - 2026-08-19

### Fixed

- CLI `--version`, app-server client metadata, and generated capability
  lockfiles now derive their version from the published `package.json` instead
  of duplicated constants that remained at 0.3.0 in v0.3.1.
- Added end-to-end and integration regression tests that fail whenever runtime
  version metadata drifts from the package version.

## [0.3.1] - 2026-08-19

### Fixed

- Regenerated the demo MP4, square cut, GIF, and poster from the CtxWise SVG
  sources so no stale CtxRay wordmark remains in current promotional assets.
- Added `CTXWISE_CODEX_BIN` as the preferred executable override while keeping
  `CTXRAY_CODEX_BIN` as a compatibility fallback.

### Changed

- Updated `smol-toml` to 1.8.0 and `tsx` to 4.23.12.
- Completed the public rebrand cleanup in current documentation, copyright,
  and release metadata.

## [0.3.0] - 2026-08-14

### Changed

- Renamed the product to **CtxWise** to leave the PyPI `ctxray` collision and
  keep the `ctx` prefix. Display name, CLI, npm package, plugin ID, skill,
  lockfile generator, and brand assets now use `ctxwise` /
  `@framy2/ctxwise`.
- New lockfiles write `generator.name: "ctxwise"`. Existing `ctxray`
  lockfiles still parse. The `ctxray` binary remains a compatibility alias
  for one release.
- GitHub links now point at `FramY2/ctxwise`. The repository has been renamed;
  do not recreate an empty `FramY2/ctxray` or the redirects will break.

## [0.2.3] - 2026-08-12

### Added

- `npm run benchmark:reproduce` for a fresh two-turn community ledger with an
  automatically generated ID and a printed full-matrix resume command.
- A bounded `share.md` report and deterministic `SHA256SUMS.txt` for community
  benchmark artifacts.
- TDD coverage for community planning, evidence labels, unsafe identifiers,
  bundled-ledger protection, and exact UTF-8 checksums.

### Fixed

- The documented preflight no longer reuses the committed v1 ledger and exits
  without performing a fresh reproduction.
- Bundled evidence IDs, traversal-like IDs, oversized IDs, ambiguous flags,
  and invalid turn limits now fail before Codex is invoked.

### Changed

- The first community run explicitly states that it may consume two Codex
  turns and never asserts that a locally generated report is independent.

## [0.2.2] - 2026-08-11

### Added

- Project-scope discovery that follows Codex root markers from the active
  working directory, including configured marker names.
- Regression coverage for nested guidance, configured fallback filenames,
  aggregate byte limits, global override fallback, and active lockfile scope.

### Fixed

- `audit`, `map`, and profile compilation now inventory the active guidance
  chain from the project root to the current working directory instead of
  treating the current directory as the root.
- Project guidance now honors `AGENTS.override.md`, configured fallback names,
  and `project_doc_max_bytes`, including truncation of the final active file.
- Empty global overrides now fall back to `AGENTS.md`, matching Codex.
- Capability locks include the active nested guidance chain and exclude
  unrelated sibling instructions.

## [0.2.1] - 2026-08-09

### Added

- A second 20-turn maintainer benchmark ledger with checksums, a conservative
  nine-pair report, and a transparent validator erratum.
- A regression test that keeps repository-backed benchmark fixtures aligned
  with current package metadata.

### Fixed

- Updated the benchmark's package-name fixture after the npm package became
  scoped as `@framy2/ctxray`.
- Replaced prompt-role aggregation through a plain object with a `Map`, so
  prototype-like role names remain ordinary data instead of mutating object
  behavior.

### Security

- Enabled GitHub CodeQL extended analysis for JavaScript/TypeScript with local
  and remote threat sources, fixed its actionable finding, and documented the
  CLI's local-operator trust boundary.

## [0.2.0] - 2026-08-09

### Added

- `ctxray drift` for deterministic, schema-validated comparison of redacted
  capability locks, with `--fail-on-drift` for CI.
- Reusable CtxRay mark, README hero, and GitHub social-preview artwork.
- A 20-second, 60 fps product demo with stationary scenes, brand-aligned
  diagonal transitions, a square social cut, and reproducible SVG sources.
- A measurable, evidence-first visibility plan and refreshed launch assets.

### Changed

- Reworked the README around the product problem, quick proof, and a shorter
  path from discovery to independent reproduction.

## [0.1.0] - 2026-08-09

### Added

- Resumable, quality-gated live benchmark harness and public machine-readable
  Luna/Terra/Sol results.
- A 48-second MP4/GIF evidence demo built from measured results (superseded by
  the shorter v0.2 product cut).
- Benchmark-result feedback issue form and launch kit.
- Public npm bootstrap package `@framy2/ctxray@0.1.0`; future releases use
  GitHub OIDC trusted publishing.

- Local Codex context, skill, plugin, agent, and MCP audit.
- Active-plugin filtering that excludes stale, backup, and uninstalled cache entries.
- Bounded local Mermaid context map.
- Privacy-safe prompt X-Ray.
- Opt-in pre-turn prompt estimate kept separate from aggregate usage.
- Strict YAML-to-native-Codex profile compiler with backups.
- Redacted capability lockfile.
- Exact `codex exec --json` usage parser.
- Subscription-safe credit/quota receipt and opt-in API equivalent.
- API-key price estimate using a dated official rate catalog.
- Local Codex app-server account/quota reader.
- Explicitly invoked Codex plugin and repository marketplace.
- Unit, integration, and process-level end-to-end test suite.
- GitHub issue/PR templates, CI matrix, Dependabot, and OIDC npm release gate.

### Fixed

- Windows now resolves the public npm Codex launcher before the protected
  desktop-app binary.
