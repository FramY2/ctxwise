# Review MCP changes offline

A recovery tool can be essential even if a normal session never calls it.
Save two complete `tools/list` responses locally, removing sensitive
descriptions before sharing any fixture.

```sh
node dist/cli.js mcp-compare examples/mcp/before.json examples/mcp/without-restore.json --must-keep backup/restore
node dist/cli.js mcp-compare examples/mcp/before.json examples/mcp/after.json --must-keep backup/restore --json
```

The first command exits 2 because the candidate dropped `restore`.
The second succeeds with two remaining tools. Repeat `--must-keep` for
multiple requirements. A name without a server must be unambiguous. Use
`--must-keep backup/@team/restore` for a scoped tool on server `backup`. For
unqualified anonymous snapshots, use a plain tool name. Removing other
tools is informational. Use a separate contract test to verify arguments
and run a controlled fixture to check behavior.

## Input and output

Supply a JSON tool array, `{"tools":[...]}`, `{"result":{"tools":[...]}}`,
a named `{"server":"backup","tools":[...]}` response or a multi-server map.

```json
{
  "servers": {
    "backup": { "tools": [{ "name": "read" }, { "name": "restore" }] },
    "catalog": { "tools": [{ "name": "read" }] }
  }
}
```

Each input must be a regular UTF-8 file of at most 16 MiB.
Keep server names consistent across snapshots.
Comparison rejects ambiguous names, duplicate tools, incomplete pagination
and malformed responses with exit 1. It reads only the two supplied files.
It never connects to a server. Examples are in [examples/mcp](../examples/mcp).

`mcp-xray` and `mcp-prune` also discover local configurations. A single
anonymous snapshot is attributed to `schema-file`. Provide the server name
when attributing a snapshot to a declaration. A probe that times out, fails
or returns only a first page leaves the total unknown. A measured empty list
has a known count of zero. Reports omit raw server commands, arguments,
URLs, cwd and environment values. They can still show tool and server names.

The estimate uses the length of the serialized name, description and input
schema divided by four and rounded up per tool. It describes a catalog.
Clients can defer tool loading, filter tools or cache input. No per-turn
saving, invoice or quality improvement follows from the estimate alone.

## Preview a wrapper

```sh
node dist/cli.js mcp-wrap --project ../my-repo --format toml --server backup
node dist/cli.js mcp-wrap --project ../my-repo --format json
node dist/cli.js mcp-wrap --project ../my-repo --format vscode --read-only
```

Output is a partial local proposal using `@framy2/mcp-diet@0.3.1`. Review
and merge individual entries into the existing configuration. The command
does not write files, install a package or start a server. Literal environment
values are omitted. Supply the actual values separately, including Codex
`env_vars` names. Inspect command paths, environment mappings, authorization
and other original options before use. Some unsupported or ambiguous
commands, HTTP servers and existing wrappers are skipped. Tool names and
read-only annotations are hints, not an authorization mechanism.

For pruning, start with `mcp-prune --disable backup --dry-run`. Applying
`--disable` changes project configuration and can rewrite JSON formatting.
Keep a private copy of the original beforehand. Avoid committing backups or
generated configurations. The optional `--probe-stdio` flag starts configured
local commands and can inherit environment variables. Use it only with
trusted configurations. No probing is needed to compare saved manifests.

In 2.2.0 and later the selected project is the default working directory
for a live probe. A relative server `cwd` is resolved from that project.
If you normally run CtxWise from another folder, check that any relative
script paths still point to the intended files.
