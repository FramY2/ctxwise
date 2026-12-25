import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import {
  basename,
  delimiter,
  extname,
  isAbsolute,
  join,
  resolve,
} from "node:path";

// A program name is a single filename. Explicit paths can contain spaces.
// This validates selection, not the behavior of a program the operator trusts.
const PROGRAM_NAME = /^[\p{L}\p{N}_.@+][\p{L}\p{M}\p{N}_.@+-]*$/u;
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function localWindowsPath(path: string): boolean {
  return /^[a-z]:[\\/][^:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/iu.test(path);
}

export function validSelector(
  value: string,
  platform = process.platform,
): boolean {
  if (!value || value !== value.trim() || CONTROL.test(value)) return false;
  if (platform === "win32" && (/^[\\/]/.test(value) || value.includes(":")))
    return localWindowsPath(value);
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

async function runnable(path: string): Promise<boolean> {
  if (!localAbsolute(path)) return false;
  try {
    const target = await realpath(path);
    if (!localAbsolute(target) || !(await stat(target)).isFile()) return false;
    await access(target, constants.X_OK);
    return true;
  } catch {
    return false;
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
      if (await runnable(file)) return file;
    }
  }
  throw new Error("Local executable not found or not runnable.");
}
