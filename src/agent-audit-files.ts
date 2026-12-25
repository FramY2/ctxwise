import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

import { localHomePath } from "./codex-home.js";

/** Project and user files have independent, operator-selected boundaries.
 * Preserve their lexical spelling for reports and check each physical child
 * before traversal, including fixed paths such as .claude/projects. */
export async function agentAuditFiles(
  input: string,
  label: "Project root" | "Claude home" | "Codex home",
) {
  const invalid = () =>
    new Error(
      `${label} must be a local directory. Specify a link's target directly.`,
    );
  let root: string;
  try {
    // Only the home accepts "~" as shorthand. A project named "~" is literal.
    root = localHomePath(
      label === "Project root" && input.startsWith("~")
        ? resolve(input)
        : input,
    );
  } catch {
    throw invalid();
  }
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw invalid();
  });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw invalid();
  const physical = info ? await realpath(root) : undefined;
  if (physical && dirname(physical) !== (await realpath(dirname(root))))
    throw invalid();

  async function checked(path: string, kind: "file" | "directory") {
    if (!physical) return;
    const parts = relative(root, path).split(sep);
    let parent = physical;
    for (const [i, name] of parts.entries()) {
      if (!name || name === "." || name === ".." || /[/\\:\p{Cc}]/u.test(name))
        return;
      const child = resolve(parent, name);
      if (!child.startsWith(parent + sep) || dirname(child) !== parent) return;
      const entry = await lstat(child, { bigint: true }).catch(() => undefined);
      if (!entry || entry.isSymbolicLink()) return;
      const last = i === parts.length - 1;
      const wantFile = last && kind === "file";
      if (wantFile ? !entry.isFile() : !entry.isDirectory()) return;
      const actual = await realpath(child).catch(() => undefined);
      if (
        !actual ||
        !actual.startsWith(physical + sep) ||
        dirname(actual) !== parent
      )
        return;
      if (last) return { actual, entry };
      parent = actual;
    }
  }

  async function readBytes(path: string) {
    const file = await checked(path, "file");
    if (!file) return;
    // Check the opened descriptor against the regular file seen by lstat.
    const handle = await open(
      file.actual,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    ).catch(() => undefined);
    if (!handle) return;
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        opened.dev !== file.entry.dev ||
        opened.ino !== file.entry.ino
      )
        return;
      return await handle.readFile().catch(() => undefined);
    } finally {
      await handle.close();
    }
  }

  async function list(path: string) {
    const dir = await checked(path, "directory");
    if (!dir) return [];
    return readdir(dir.actual, { withFileTypes: true }).catch(() => []);
  }

  async function walk(
    dir: string,
    predicate: (name: string) => boolean,
    depth: number,
  ): Promise<string[]> {
    if (depth < 0) return [];
    const results: string[] = [];
    for (const entry of await list(dir)) {
      if ([".git", "node_modules", "dist", "coverage"].includes(entry.name))
        continue;
      const full = join(dir, entry.name);
      if (entry.isFile() && predicate(entry.name)) results.push(full);
      else if (entry.isDirectory())
        results.push(...(await walk(full, predicate, depth - 1)));
    }
    return results.sort();
  }

  return {
    root,
    readBytes,
    read: async (path: string) => (await readBytes(path))?.toString("utf8"),
    list,
    walk,
    hasFile: async (path: string) => !!(await checked(path, "file")),
  };
}
