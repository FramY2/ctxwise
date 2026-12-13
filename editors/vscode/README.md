# CtxWise for VS Code and Cursor

The status bar shows a local estimate such as `CtxWise: ~2.4k tok · Grade A · 0 secrets`. Hover to see scanned files, the selected Codex guidance file, declared MCP servers and potential credentials. A grade is a review aid. A clean result cannot rule out every secret.

## What the estimate includes

The extension reads saved files in the active workspace root. For Codex, `AGENTS.override.md` takes precedence over `AGENTS.md` even when the override is empty. The secret scan still checks both. The byte indicator compares selected root guidance to the default 32 KiB limit. Nested instructions, global files and custom limits can change what Codex loads.

The heuristic adds one token per four bytes of guidance across agents and 1,200 tokens per distinct enabled MCP server name. It includes Claude rules under `.claude/rules/`, `.cursorrules`, and declarations from `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json` and `.codex/config.toml`. File estimates for settings and configuration are shown separately. Actual usage depends on which files and schemas the client loads and caches.

## Commands

- **Run Full Audit** opens `npx @framy2/ctxwise agents`.
- **Scan Secrets (Shield)** opens `npx @framy2/ctxwise shield --fail-on-risk`.
- **Inspect MCP Declarations** opens `npx @framy2/ctxwise mcp-xray`. It does not start configured MCP servers. For schema estimates, supply a saved tools/list response with `--schema-file tools.json` in the terminal.
- **Refresh Context Status** rescans saved files.

Only invoke terminal commands in a trusted workspace. The status bar runs locally without invoking npm. Commands that use `npx` may download a package.

## Build and test locally

```shell
cd editors/vscode
npm run build
npm test
```
