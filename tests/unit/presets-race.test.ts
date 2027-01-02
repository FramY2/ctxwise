import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { applyPresetToProject } from "../../src/presets.js";
import { withTempDir } from "../support/temp.js";

const BUDGET = "ctxwise.budget.yaml";
const other = vi.hoisted(() => ({
  /** Another process creates this file right after the last check. */
  late: "",
  /** Another process fills the new budget and adds a guide before ours. */
  takesOver: false,
  /** The disk rejects the first write. */
  failsToWrite: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const { dirname, join } = await import("node:path");
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      const path = String(args[0]);
      try {
        return await fs.lstat(...args);
      } finally {
        if (other.late && path.endsWith("CLAUDE.md")) {
          await fs.writeFile(join(dirname(path), other.late), "Late file.\n");
        }
      }
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const path = String(args[0]);
      if (other.takesOver && path.endsWith("AGENTS.md")) {
        await fs.writeFile(join(dirname(path), "ctxwise.budget.yaml"), "Mine.");
        await fs.writeFile(path, "Mine.");
      }
      const handle = await fs.open(...args);
      if (other.failsToWrite) {
        handle.writeFile = () => Promise.reject(new Error("ENOSPC"));
      }
      return handle;
    },
  };
});

function apply(projectRoot: string) {
  return applyPresetToProject({
    projectRoot,
    presetName: "nuxt-vue",
    writeGuidance: true,
    preserveExisting: true,
  });
}

describe("Preset writes racing with another process", () => {
  afterEach(() => {
    Object.assign(other, { late: "", takesOver: false, failsToWrite: false });
  });

  it.each([BUDGET, "AGENTS.md", "CLAUDE.md"])(
    "keeps a late %s and leaves none of its own files behind",
    async (name) => {
      await withTempDir("ctxwise-preset-race-", async (projectRoot) => {
        other.late = name;
        await expect(apply(projectRoot)).rejects.toThrow(
          new RegExp(`${name}.*--project`),
        );
        expect(await readdir(projectRoot)).toEqual([name]);
        expect(await readFile(join(projectRoot, name), "utf8")).toBe(
          "Late file.\n",
        );
      });
    },
  );

  it("never removes a new file that another process has filled", async () => {
    await withTempDir("ctxwise-preset-race-", async (projectRoot) => {
      other.takesOver = true;
      await expect(apply(projectRoot)).rejects.toThrow(
        /AGENTS\.md.*--project.*Left in place: ctxwise\.budget\.yaml/,
      );
      for (const name of [BUDGET, "AGENTS.md"]) {
        expect(await readFile(join(projectRoot, name), "utf8")).toBe("Mine.");
      }
    });
  });

  it("names the files to check when a write fails", async () => {
    await withTempDir("ctxwise-preset-race-", async (projectRoot) => {
      other.failsToWrite = true;
      await expect(apply(projectRoot)).rejects.toThrow(
        /ctxwise\.budget\.yaml, AGENTS\.md, CLAUDE\.md/,
      );
    });
  });
});
