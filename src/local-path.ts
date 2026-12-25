import { basename, dirname, join, parse, resolve, sep } from "node:path";

// A home or executable may live on a different drive to the project.
// Allow local volumes only. Never accept device paths or alternate streams.
const LOCAL_ROOTS =
  process.platform === "win32"
    ? Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (letter) => letter + ":\\")
    : ["/"];

export function validWindowsComponent(name: string): boolean {
  return (
    !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(
      name,
    )
  );
}

/** Check a normalized absolute path component by component before accessing it. */
export function checkedLocalPath(absolute: string): string | undefined {
  const volume = parse(absolute).root.toUpperCase();
  const root = LOCAL_ROOTS.find((allowed) => allowed === volume);
  if (!root || absolute.length === root.length) return;
  let directory = root;
  for (const component of absolute.slice(root.length).split(sep)) {
    const name = basename(component);
    if (
      !name ||
      name !== component ||
      name === "." ||
      name === ".." ||
      /[\\/:\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
      (process.platform === "win32" && !validWindowsComponent(name))
    )
      return;
    const child = resolve(directory, name);
    if (!child.startsWith(join(directory, sep)) || dirname(child) !== directory)
      return;
    directory = child;
  }
  return directory;
}
