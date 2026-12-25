import { chmod, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  resolveCodexInvocation,
  resolveSpawnInvocation,
} from "../../src/codex-command.js";
import {
  collectMcpEvidence,
  type McpServerDeclaration,
} from "../../src/mcp-xray.js";
import { queryAccountSnapshot } from "../../src/app-server.js";
import { localExecutable } from "../../src/local-executable.js";
import { withTempDir } from "../support/temp.js";

const local: McpServerDeclaration = {
  source: "project-mcp-json",
  name: "fixture",
  transport: "stdio",
  command: process.execPath,
};

describe("executable selection", () => {
  it("only searches absolute local Windows PATH entries for executables and npm launchers", async () => {
    const lookups: string[] = [];
    const fileExists = async (path: string) => {
      lookups.push(path);
      return false;
    };
    const env = {
      PATH: ".;bin;D:relative;\\\\server\\share;C:\\Tools",
      APPDATA: "relative",
      npm_config_prefix: ".",
    };
    await resolveSpawnInvocation("sample", [], {
      platform: "win32",
      env,
      fileExists,
    });
    await resolveCodexInvocation("codex", {
      platform: "win32",
      env,
      fileExists,
    });
    expect(lookups.length).toBeGreaterThan(0);
    for (const path of lookups) expect(path).toMatch(/^C:\\Tools[\\/]/);
  });

  it("rejects ambiguous Windows selectors before any lookup", async () => {
    const fileExists = vi.fn(async () => true);
    for (const command of [
      "",
      "tool --version",
      "--flag",
      "D:tool",
      "C:\\bin\\",
      "C:\\bin\\nul.exe",
      "\\\\server\\share\\tool.exe",
      "\\bin\\tool",
      "tool\n",
    ]) {
      const result = await resolveSpawnInvocation(command, [], {
        platform: "win32",
        env: { PATH: "C:\\Tools" },
        fileExists,
      });
      expect(result.source).toBe("unresolved");
    }
    expect(fileExists).not.toHaveBeenCalled();
  });

  it("rejects a command line in place of a Codex executable with no raw input in the error", async () => {
    await expect(
      queryAccountSnapshot({ command: "program --private-value" }),
    ).rejects.toThrow(/^Invalid local executable\.$/);
  });

  it("normalizes bare names to executable files and keeps the argument vector intact", async () => {
    const args = ["a b", "a&b", "two\nlines"];
    const spawnImpl = vi.fn(() => {
      throw new Error("stop before launching");
    });
    await collectMcpEvidence(
      [{ ...local, command: basename(process.execPath), args }],
      {
        probeStdio: true,
        baseEnv: { PATH: dirname(process.execPath) },
        spawnImpl,
      },
    );
    expect(spawnImpl).toHaveBeenCalledWith(
      process.execPath,
      args,
      expect.objectContaining({ shell: false }),
    );
  });

  it("uses the same project directory to resolve and start a probe without an explicit cwd", async () => {
    await withTempDir("ctxwise-probe-root-", async (repoRoot) => {
      const spawnImpl = vi.fn(() => {
        throw new Error("stop before launching");
      });
      await collectMcpEvidence([{ ...local, args: ["./server.js"] }], {
        probeStdio: true,
        baseEnv: {},
        repoRoot,
        spawnImpl,
      });
      expect(spawnImpl).toHaveBeenCalledWith(
        process.execPath,
        ["./server.js"],
        expect.objectContaining({ cwd: repoRoot, shell: false }),
      );
    });
  });

  it("selects explicit local programs with spaces, never an implicit relative PATH", async () => {
    await withTempDir("ctxwise-bin-", async (root) => {
      const file = process.platform === "win32" ? "example.exe" : "example";
      const bin = join(root, "My tools");
      await mkdir(bin);
      const target = join(bin, file);
      await writeFile(target, "fixture", { mode: 0o700 });
      // The Windows temporary directory may use an 8.3 alias.
      const canonical = await realpath(target);
      await expect(
        localExecutable(file, root, { PATH: "My tools" }),
      ).rejects.toThrow();
      await expect(
        localExecutable(join("My tools", file), root, {}),
      ).resolves.toBe(canonical);
      await expect(localExecutable(file, root, { PATH: bin })).resolves.toBe(
        canonical,
      );
      if (process.platform !== "win32") {
        await chmod(target, 0o600);
        await expect(localExecutable(target)).rejects.toThrow();
      }
    });
  });

  it.runIf(process.platform !== "win32")(
    "keeps an installed symlink name without needing to list its directory",
    async () => {
      await withTempDir("ctxwise-bin-link-", async (root) => {
        const binary = join(root, "runtime");
        const launcher = join(root, "launcher");
        await writeFile(binary, "fixture", { mode: 0o700 });
        await symlink(binary, launcher);
        await chmod(root, 0o100);
        try {
          await expect(
            localExecutable("launcher", root, { PATH: root }),
          ).resolves.toBe(join(await realpath(root), "launcher"));
        } finally {
          await chmod(root, 0o700);
        }
      });
    },
  );

  it("does not start an unresolved program, a directory or a malformed resolver result", async () => {
    await withTempDir("ctxwise-executable-", async (root) => {
      const spawnImpl = vi.fn(() => {
        throw new Error("unexpected launch");
      });
      for (const path of [
        root,
        join(root, "missing.exe"),
        "not a single name",
      ]) {
        const result = await collectMcpEvidence([local], {
          probeStdio: true,
          baseEnv: {},
          resolveCommand: async () => ({
            command: path,
            args: [],
            source: "native",
          }),
          spawnImpl,
        });
        expect(result.observations).toEqual([
          { server: "fixture", status: "failed", toolCount: null },
        ]);
      }
      expect(spawnImpl).not.toHaveBeenCalled();
    });
  });
});

describe("stdio environment", () => {
  it("keeps string values and one Windows PATH override without inherited or prototype keys", async () => {
    const env = Object.fromEntries([
      ["Path", "C:\\Tools"],
      ["__proto__", "hidden"],
      ["prototype", "hidden"],
      ["constructor", "hidden"],
      ["SAMPLE", "ok"],
    ]);
    let received: Record<string, string | undefined> | undefined;
    await collectMcpEvidence([{ ...local, env }], {
      probeStdio: true,
      platform: "win32",
      baseEnv: { PATH: "C:\\Old", OTHER: "kept", SKIP: undefined },
      resolveCommand: async (command, args = [], options) => {
        received = options?.env;
        return { command, args, source: "unresolved" };
      },
    });
    expect(received).toBeDefined();
    expect(Object.getPrototypeOf(received!)).toBeNull();
    expect(
      Object.entries(received!)
        .map(([k, v]) => [k.toUpperCase(), v])
        .sort(),
    ).toEqual([
      ["OTHER", "kept"],
      ["PATH", "C:\\Tools"],
      ["SAMPLE", "ok"],
    ]);
  });

  it("refuses malformed environment entries before resolving a live server", async () => {
    const resolveCommand = vi.fn(async () => {
      throw new Error("unexpected resolution");
    });
    for (const env of [
      { "": "x" },
      { "A=B": "bad" },
      { "A\0B": "bad" },
      { KEY: "bad\0value" },
    ] as Record<string, string>[]) {
      const evidence = await collectMcpEvidence([{ ...local, env }], {
        probeStdio: true,
        resolveCommand,
      });
      expect(evidence.observations[0]?.status).toBe("failed");
    }
    expect(resolveCommand).not.toHaveBeenCalled();
  });
});
