import { homedir } from "node:os";
import { basename, dirname, join, parse, resolve, sep } from "node:path";

// A home can live on a different drive to the project. Its root must be a
// conventional local volume. Never use a UNC share or a device namespace.
const LOCAL_ROOTS =
  process.platform === "win32"
    ? Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => letter + ":\\")
    : ["/"];

export const INVALID_CODEX_HOME =
  "Codex home must be a local directory with an unambiguous path. Specify the target of a link directly.";

// The home is an operator-selected root, which may be on a different drive
// from the checkout. Validate its local volume and each component before
// any filesystem lookup. Never accept device paths or alternate streams.
export function localHomePath(input: string): string {
  if (
    !input.trim() ||
    /^[\\/]{2}/.test(input) ||
    /^[a-z]:(?![\\/])/i.test(input) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(input)
  )
    throw new Error(INVALID_CODEX_HOME);
  const expanded =
    input === "~"
      ? homedir()
      : input.startsWith("~/") || input.startsWith("~\\")
        ? join(homedir(), input.slice(2))
        : input;
  const absolute = resolve(expanded);
  const volume = parse(absolute).root.toUpperCase();
  const root = LOCAL_ROOTS.find((allowed) => allowed === volume);
  if (!root || absolute.length === root.length)
    throw new Error(INVALID_CODEX_HOME);
  let directory = root;
  for (const component of absolute.slice(root.length).split(sep)) {
    const name = basename(component);
    if (
      !name ||
      name !== component ||
      name === "." ||
      name === ".." ||
      /[\\/:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
      (process.platform === "win32" &&
        (/[. ]$/.test(name) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)))
    )
      throw new Error(INVALID_CODEX_HOME);
    const child = resolve(directory, name);
    if (!child.startsWith(join(directory, sep)) || dirname(child) !== directory)
      throw new Error(INVALID_CODEX_HOME);
    directory = child;
  }
  return directory;
}
