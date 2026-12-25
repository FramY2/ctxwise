import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkedLocalPath } from "./local-path.js";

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
  const directory = checkedLocalPath(resolve(expanded));
  if (!directory) throw new Error(INVALID_CODEX_HOME);
  return directory;
}
