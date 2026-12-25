import { constants } from "node:fs";
import { mkdir, open, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { auditCodexSurface } from "../../src/audit.js";
import { localHomePath } from "../../src/codex-home.js";
import { withTempDir } from "../support/temp.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

describe("Codex audit directory boundaries", () => {
  it("reports an unreadable override instead of counting lower-priority guidance", async () => {
    await withTempDir("ctxwise-guidance-permission-", async (projectRoot) => {
      await writeFile(join(projectRoot, "AGENTS.override.md"), "Selected");
      await writeFile(join(projectRoot, "AGENTS.md"), "Fallback");
      vi.mocked(open).mockRejectedValueOnce(
        Object.assign(new Error("private-path"), { code: "EACCES" }),
      );
      await expect(auditCodexSurface({ projectRoot })).rejects.toThrow(
        /^Cannot read an audit entry under the selected project root\.$/,
      );
    });
  });

  it("keeps project config, definitions, skills and scripts under the selected root", async () => {
    await withTempDir("ctxwise-audit-redirect-", async (dir) => {
      const projectRoot = join(dir, "repo");
      const other = join(dir, "repo-backup");
      const tool = join(projectRoot, ".agents", "skills", "tool");
      await mkdir(tool, { recursive: true });
      await mkdir(join(other, "agents"), { recursive: true });
      await mkdir(join(other, "skills", "outside"), { recursive: true });
      await writeFile(join(other, "config.toml"), "[mcp_servers.outside]\n");
      await writeFile(join(other, "agents", "agent.toml"), "name = 'outside'");
      await writeFile(
        join(other, "skills", "outside", "SKILL.md"),
        "# Outside",
      );
      await writeFile(join(tool, "SKILL.md"), "# Local");
      await symlink(other, join(projectRoot, ".codex"), "junction");
      await symlink(other, join(tool, "scripts"), "junction");
      await mkdir(join(projectRoot, "nested"));
      await symlink(other, join(projectRoot, "nested", ".agents"), "junction");
      const report = await auditCodexSurface({
        projectRoot,
        workingDirectory: join(projectRoot, "nested"),
      });
      expect(report.sources).toEqual([]);
      expect(report.mcpServers).toEqual([]);
      expect(report.skills).toEqual([
        expect.objectContaining({ name: "tool", scriptCount: 0 }),
      ]);
    });
  });
  it("expands the user shortcut and recognizes ordinary local volumes without accessing them", () => {
    const user = localHomePath(homedir());
    expect(localHomePath("~")).toBe(user);
    for (const prefix of ["~/", "~\\"])
      expect(localHomePath(prefix + "settings")).toBe(join(user, "settings"));
    if (process.platform === "win32") {
      expect(localHomePath("a:\\Local Config\\Codex")).toBe(
        "A:\\Local Config\\Codex",
      );
      for (const name of ["COM1", "nul.txt", "folder.", "trailing ", "aux"]) {
        expect(() => localHomePath(join(user, name))).toThrow(/Codex home/);
      }
    }
  });
  it("rejects ambiguous home names and volume roots before any discovery", async () => {
    await withTempDir("ctxwise-audit-invalid-", async (projectRoot) => {
      for (const codexHome of [
        join(projectRoot, "control\nname"),
        join(projectRoot, "folder\u202Ecodex"),
        join(projectRoot, "config.toml:stream"),
        parse(projectRoot).root,
        "//server/share/folder",
        "C:drive-relative",
      ]) {
        await expect(
          auditCodexSurface({ projectRoot, codexHome }),
        ).rejects.toThrow(/Codex home must be/);
      }
    });
  });
  it("supports normalized Unicode home names and direct local children", async () => {
    await withTempDir("ctxwise-audit-unicode-", async (projectRoot) => {
      const home = join(projectRoot, "Codex di José (開発)");
      await mkdir(home);
      await writeFile(join(home, "config.toml"), "[mcp_servers.real]\n");
      const report = await auditCodexSurface({
        projectRoot,
        codexHome: home + "/sub/..",
      });
      expect(report.mcpServers).toEqual(["real"]);
    });
  });
  it("uses nonblocking, no-follow reads where available and closes file handles", async () => {
    await withTempDir("ctxwise-audit-open-", async (root) => {
      const home = join(root, "home");
      await mkdir(home);
      await writeFile(join(home, "config.toml"), "");
      vi.mocked(open).mockClear();
      await auditCodexSurface({ projectRoot: root, codexHome: home });
      expect(open).toHaveBeenCalledTimes(1);
      expect(vi.mocked(open).mock.calls[0]?.[1]).toBe(
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      const result = await vi.mocked(open).mock.results[0]?.value;
      expect(result?.fd).toBe(-1);
    });
  });
  it("preserves user skills when the explicitly selected home does not exist", async () => {
    await withTempDir("ctxwise-audit-user-", async (root) => {
      const projectRoot = join(root, "repo");
      const skill = join(root, ".agents", "skills", "user-tool");
      await mkdir(projectRoot);
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, "SKILL.md"), "# User skill");
      const report = await auditCodexSurface({
        projectRoot,
        codexHome: join(root, "missing-home"),
      });
      expect(report.skills.map((item) => item.path)).toEqual([
        "user/.agents/skills/user-tool/SKILL.md",
      ]);
      expect((await auditCodexSurface({ projectRoot })).skills).toEqual([]);
    });
  });
  it("accepts a user-selected relative home outside the project, including spaces, and inventories direct profiles only", async () => {
    await withTempDir("ctxwise-audit-local-", async (root) => {
      const projectRoot = join(root, "repo");
      const home = join(root, "local Codex home");
      await mkdir(projectRoot);
      await mkdir(join(home, "nested"), { recursive: true });
      await writeFile(join(home, "config.toml"), "[mcp_servers.real]\n");
      await writeFile(join(home, "local.config.toml"), "model = 'local'");
      await writeFile(
        join(home, "nested", "other.config.toml"),
        "model = 'other'",
      );
      await mkdir(join(home, "folder.config.toml"));
      const report = await auditCodexSurface({
        projectRoot,
        codexHome: relative(process.cwd(), home),
      });
      expect(report.mcpServers).toEqual(["real"]);
      expect(report.sources.map((source) => source.path)).toEqual([
        "codex-home/config.toml",
        "codex-home/local.config.toml",
      ]);
      expect(JSON.stringify(report)).not.toContain(root);
    });
  });
  it("does not enter a redirected Codex home or return information about its target", async () => {
    await withTempDir("ctxwise-audit-link-", async (root) => {
      const projectRoot = join(root, "repo");
      const target = join(root, "elsewhere");
      const home = join(root, ".codex");
      await mkdir(projectRoot);
      await mkdir(target);
      await writeFile(join(target, "config.toml"), "[mcp_servers.outside]\n");
      await writeFile(join(target, "outside.config.toml"), "model = 'other'");
      await symlink(target, home, "junction");
      await expect(
        auditCodexSurface({ codexHome: home, projectRoot }),
      ).rejects.toThrow(/Codex home must be a local directory/i);
    });
  });
  it("skips non-regular config entries and still inventories safe profiles", async () => {
    await withTempDir("ctxwise-audit-entry-", async (root) => {
      const home = join(root, "home");
      const projectRoot = join(root, "repo");
      await mkdir(home);
      await mkdir(projectRoot);
      await symlink(projectRoot, join(home, "config.toml"), "junction");
      await writeFile(join(home, "work.config.toml"), "model = 'ok'");
      const report = await auditCodexSurface({ codexHome: home, projectRoot });
      expect(report.sources.map((source) => source.path)).toEqual([
        "codex-home/work.config.toml",
      ]);
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: "unsafe-audit-file",
          paths: ["codex-home/config.toml"],
        }),
      );
      expect(JSON.stringify(report)).not.toContain(root);
    });
  });
  it.runIf(process.platform !== "win32")(
    "ignores linked config and profile files, including a sibling with a shared path prefix",
    async () => {
      await withTempDir("ctxwise-audit-files-", async (root) => {
        const home = join(root, "home");
        const outside = join(root, "home-backup");
        await mkdir(home);
        await mkdir(outside);
        await writeFile(
          join(outside, "config.toml"),
          "[mcp_servers.outside]\n",
        );
        await symlink(
          join(outside, "config.toml"),
          join(home, "config.toml"),
          "file",
        );
        await symlink(
          join(outside, "config.toml"),
          join(home, "linked.config.toml"),
          "file",
        );
        const report = await auditCodexSurface({
          projectRoot: root,
          codexHome: home,
        });
        expect(report.sources).toEqual([]);
        expect(report.mcpServers).toEqual([]);
        expect(JSON.stringify(report)).not.toContain("outside");
      });
    },
  );
  it("handles absent homes without scanning the project as home", async () => {
    await withTempDir("ctxwise-audit-no-home-", async (projectRoot) => {
      await writeFile(
        join(projectRoot, "config.toml"),
        "[mcp_servers.unrelated]\n",
      );
      for (const options of [
        { projectRoot },
        { projectRoot, codexHome: join(projectRoot, "not-present") },
      ]) {
        const report = await auditCodexSurface(options);
        expect(report.sources).toEqual([]);
        expect(report.mcpServers).toEqual([]);
      }
    });
  });
});
