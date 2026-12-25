import { constants } from "node:fs";
import { access, lstat, readdir, realpath, stat } from "node:fs/promises";
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
  win32,
} from "node:path";
import { checkedLocalPath, validWindowsComponent } from "./local-path.js";

// A program name is a single filename. Explicit paths can contain spaces.
// This validates selection, not the behavior of a program the operator trusts.
const PROGRAM_NAME = /^[\p{L}\p{N}_.@+][\p{L}\p{M}\p{N}_.@+-]*$/u;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function localWindowsPath(path: string): boolean {
  return (
    /^[a-z]:[\\/][^:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/iu.test(path) &&
    win32.normalize(path).slice(3).split("\\").every(validWindowsComponent)
  );
}

export function validSelector(
  value: string,
  platform = process.platform,
): boolean {
  if (!value || value !== value.trim() || CONTROL.test(value)) return false;
  if (platform === "win32") {
    if (/[\\/]$/.test(value) || !validWindowsComponent(win32.basename(value)))
      return false;
    if (/^[\\/]/.test(value) || value.includes(":"))
      return localWindowsPath(value);
  }
  if (value.endsWith("/")) return false;
  if (value.startsWith("//")) return false;
  if (value.includes("/") || (platform === "win32" && value.includes("\\")))
    return true;
  return value !== "." && value !== ".." && PROGRAM_NAME.test(value);
}

export function windowsSearchDirs(path: string): string[] {
  return path
    .split(";")
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(localWindowsPath);
}

function localAbsolute(path: string): boolean {
  return process.platform === "win32"
    ? localWindowsPath(path)
    : isAbsolute(path) && !path.startsWith("//") && !CONTROL.test(path);
}

async function selectProgram(path: string): Promise<string | undefined> {
  const selected = checkedLocalPath(path);
  if (!selected) return;
  try {
    const target = await realpath(selected);
    if (!localAbsolute(target) || !(await stat(target)).isFile()) return;
    await access(target, constants.X_OK);
    if (!(await lstat(selected)).isSymbolicLink()) return target;

    // Keep an installed launcher's own name (e.g. a virtual environment's
    // python symlink). Only accept a matching link in its real directory.
    const parent = await realpath(dirname(selected));
    if (!localAbsolute(parent)) return;
    const entries = await readdir(parent, { withFileTypes: true });
    const link = entries.find(
      (entry) => entry.isSymbolicLink() && entry.name === basename(selected),
    );
    if (!link) return;
    const launcher = join(parent, link.name);
    if ((await realpath(launcher)) === target) return launcher;
  } catch {
    // Continue PATH search on missing or inaccessible candidates.
    return;
  }
}

/** Resolve before spawn so the OS cannot fall back to the working directory.
 * Preserve the invocation path for programs installed through symlinks. */
export async function localExecutable(
  command: string,
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (!validSelector(command)) throw new Error("Invalid local executable.");
  const win = process.platform === "win32";
  const explicit = basename(command) !== command;
  const path = win
    ? Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1]
    : env.PATH;
  const dirs = explicit
    ? [resolve(cwd)]
    : win
      ? windowsSearchDirs(path ?? "")
      : (path ?? "/usr/bin:/bin").split(delimiter).filter(localAbsolute);
  const suffixes = !win || extname(command) ? [""] : [".exe", ".com"];
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const file = explicit
        ? resolve(dir, command + suffix)
        : join(dir, command + suffix);
      if (win && !/\.(exe|com)$/i.test(file)) continue;
      const executable = await selectProgram(file);
      if (executable) return executable;
    }
  }
  throw new Error("Local executable not found or not runnable.");
}
