import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  auditMultiAgentSurface,
  compressMarkdownGuidance,
  syncAgentGuidance,
  type SupportedAgentId,
} from "../../src/agents.js";
import { buildAuditSnapshot } from "../../src/audit-summary.js";
import { auditCodexSurface } from "../../src/audit.js";
import { combineBudgetSnapshots } from "../../src/budget-agents.js";
import { withTempDir } from "../support/temp.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

describe("Codex startup estimates", () => {
  it("uses the same active guidance and skill metadata as the budget", async () => {
    await withTempDir("ctxwise-active-", async (root) => {
      const projectRoot = join(root, "repo");
      const codexHome = join(root, "home", ".codex");
      const workingDirectory = join(projectRoot, "packages", "api");
      const skill = join(workingDirectory, ".agents", "skills", "review");
      await mkdir(skill, { recursive: true });
      await mkdir(codexHome, { recursive: true });
      await writeFile(join(codexHome, "AGENTS.md"), "shadowed global");
      await writeFile(join(codexHome, "AGENTS.override.md"), "home");
      await writeFile(
        join(codexHome, "config.toml"),
        'project_doc_max_bytes = 8\nproject_doc_fallback_filenames = ["TEAM.md"]\n',
      );
      await writeFile(join(projectRoot, "AGENTS.md"), "shadowed project");
      await writeFile(join(projectRoot, "AGENTS.override.md"), "root");
      await writeFile(join(workingDirectory, "TEAM.md"), "fallback");
      await writeFile(
        join(skill, "SKILL.md"),
        "---\nname: review\ndescription: Check code\n---\n" +
          "private body".repeat(1000),
      );
      const scope = { projectRoot, codexHome, workingDirectory };
      const audit = await auditCodexSurface(scope);
      const multi = await auditMultiAgentSurface(scope);
      const snapshot = buildAuditSnapshot(audit, { top: 1 });
      const budget = combineBudgetSnapshots(snapshot, multi, "all");
      expect(
        multi.agents.codex.sources.map((s) => [s.path, s.characters]),
      ).toEqual([
        ["codex-home/AGENTS.override.md", 4],
        ["project/AGENTS.override.md", 4],
        ["project/packages/api/TEAM.md", 4],
        ["project/packages/api/.agents/skills/review/SKILL.md", 16],
      ]);
      expect(multi.agents.codex.estimatedStartupTokens).toBe(7);
      expect(budget.breakdown.agents.codex).toBe(7);
      expect(JSON.stringify(multi)).not.toContain("private body");
      expect(
        (await auditMultiAgentSurface({ projectRoot, codexAudit: audit }))
          .agents.codex,
      ).toEqual(multi.agents.codex);
    });
  });
  it("supports project-only audit and counts overlapping skill roots once", async () => {
    await withTempDir("ctxwise-scope-", async (projectRoot) => {
      const skill = join(projectRoot, ".agents", "skills", "local");
      await mkdir(skill, { recursive: true });
      await writeFile(
        join(skill, "SKILL.md"),
        "---\nname: test\ndescription: data\n---\nbody",
      );
      const project = await auditMultiAgentSurface({ projectRoot });
      const combined = await auditMultiAgentSurface({
        projectRoot,
        codexHome: join(projectRoot, ".codex"),
      });
      expect(project.agents.codex.estimatedStartupTokens).toBe(2);
      expect(combined.agents.codex).toEqual(project.agents.codex);
    });
  });
});

describe("conservative instruction sync", () => {
  const targets: SupportedAgentId[] = ["codex", "claude", "cursor"];
  const cursor = ".cursor/rules/ctxwise.mdc";
  it("falls back to Claude guidance only when the preferred source is missing", async () => {
    await withTempDir("ctxwise-fallback-", async (projectRoot) => {
      await writeFile(join(projectRoot, "CLAUDE.md"), "shared rules");
      const report = await syncAgentGuidance({ projectRoot });
      expect(report.sourcePath).toBe("CLAUDE.md");
      expect(await readFile(join(projectRoot, "AGENTS.md"), "utf8")).toBe(
        "shared rules",
      );
      await writeFile(join(projectRoot, "AGENTS.md"), Buffer.from([255]));
      await expect(syncAgentGuidance({ projectRoot })).rejects.toThrow(/UTF-8/);
      expect((await readdir(projectRoot)).sort()).toEqual([
        "AGENTS.md",
        "CLAUDE.md",
      ]);
    });
  });
  it("rejects a stale opened file before reading it and closes the handle", async () => {
    await withTempDir("ctxwise-stale-", async (root) => {
      await writeFile(join(root, "AGENTS.md"), "current");
      await writeFile(join(root, "older.md"), "earlier");
      // Deterministically model a replaced directory entry after open, without
      // relying on scheduling two concurrent filesystem operations.
      const stale = await open(join(root, "older.md"), "r");
      const read = vi.spyOn(stale, "readFile");
      vi.mocked(open).mockResolvedValueOnce(stale);
      try {
        await expect(
          syncAgentGuidance({ projectRoot: root, from: "agents" }),
        ).rejects.toThrow(/changed during sync/);
        expect(read).not.toHaveBeenCalled();
        expect(stale.fd).toBe(-1);
        expect((await readdir(root)).sort()).toEqual(["AGENTS.md", "older.md"]);
      } finally {
        vi.mocked(open).mockReset();
        await stale.close();
      }
    });
  });
  it("does not accept a directory as the source or a replacement target", async () => {
    await withTempDir("ctxwise-guidance-directory-", async (root) => {
      await mkdir(join(root, "AGENTS.md"));
      await writeFile(join(root, "CLAUDE.md"), "source");
      for (const from of ["agents", "claude"] as const) {
        await expect(
          syncAgentGuidance({ projectRoot: root, from }),
        ).rejects.toThrow(/regular guidance file/);
      }
      expect((await readdir(root)).sort()).toEqual(["AGENTS.md", "CLAUDE.md"]);
    });
  });
  it("only compacts adjacent plain bullets, preserving final newline semantics", () => {
    const rule = "- Always run integration checks before release.";
    const task = "- [ ] Verify each changed workspace separately.";
    const content = [
      task,
      task,
      rule,
      rule,
      "  scoped continuation",
      rule,
      rule,
    ].join("\r\n");
    const expected = [
      task,
      task,
      rule,
      rule,
      "  scoped continuation",
      rule,
    ].join("\r\n");
    expect(compressMarkdownGuidance(content).content).toBe(expected);
    expect(compressMarkdownGuidance(expected).content).toBe(expected);
  });
  it("replaces a file instead of truncating an existing link to its original bytes", async () => {
    await withTempDir("ctxwise-replace-", async (root) => {
      await writeFile(join(root, "CLAUDE.md"), "new data");
      await writeFile(join(root, "AGENTS.md"), "original data");
      await link(join(root, "AGENTS.md"), join(root, "original.md"));
      await syncAgentGuidance({ projectRoot: root, from: "claude" });
      expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe("new data");
      expect(await readFile(join(root, "original.md"), "utf8")).toBe(
        "original data",
      );
    });
  });
  it("declines linked Cursor directories and invalid UTF-8 before staging any writes", async () => {
    await withTempDir("ctxwise-linked-", async (root) => {
      const projectRoot = join(root, "repo");
      await mkdir(projectRoot);
      await mkdir(join(root, "other"));
      await symlink(
        join(root, "other"),
        join(projectRoot, ".cursor"),
        "junction",
      );
      const source = join(projectRoot, "AGENTS.md");
      await writeFile(source, Buffer.from([255]));
      await expect(syncAgentGuidance({ projectRoot, targets })).rejects.toThrow(
        /UTF-8/,
      );
      await writeFile(source, "source");
      await expect(
        syncAgentGuidance({ projectRoot, targets, from: "agents" }),
      ).rejects.toThrow(/Cursor rules directory/);
      expect(await readdir(join(root, "other"))).toEqual([]);
      expect((await readdir(projectRoot)).sort()).toEqual([
        ".cursor",
        "AGENTS.md",
      ]);
    });
  });
  it("keeps directives, hard breaks, scoped rules, and code verbatim", () => {
    const rule = "- Always run the scoped integration checks.";
    const fence = "\x60".repeat(4);
    const content = [
      "---",
      "description: |",
      "  preserve",
      "",
      "",
      "  whitespace",
      "---",
      "<!-- keep this directive -->",
      "# Build",
      rule,
      "Line break  ",
      "# Test",
      rule,
      rule.toLowerCase(),
      "~~~~md",
      rule,
      rule,
      "",
      "",
      "~~~~",
      "    indented code  ",
      "    indented code  ",
      "<!--",
      rule,
      rule,
      "-->",
      "####",
      fence + "example",
      fence.slice(1),
      rule,
      rule,
      "",
      "",
      fence,
      "tail  ",
    ].join("\r\n");
    expect(compressMarkdownGuidance(content).content).toBe(content);
  });
  it("preflights all destinations without touching originals or leaking content", async () => {
    await withTempDir("ctxwise-conflicts-", async (root) => {
      await mkdir(join(root, ".cursor", "rules"), { recursive: true });
      await writeFile(join(root, "AGENTS.md"), "private source\n\n\nnew rules");
      await writeFile(join(root, "CLAUDE.md"), "private destination");
      await writeFile(join(root, cursor), "private cursor");
      const options = { projectRoot: root, compress: true, targets };
      const preview = await syncAgentGuidance({ ...options, dryRun: true });
      expect(preview.conflicts).toEqual(["CLAUDE.md", cursor]);
      expect(preview.writtenTargets.map((t) => t.action)).toEqual([
        "replace",
        "replace",
        "replace",
      ]);
      expect(JSON.stringify(preview)).not.toContain("private");
      await expect(syncAgentGuidance(options)).rejects.toThrow(/--from/);
      expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe(
        "private source\n\n\nnew rules",
      );
      expect(await readFile(join(root, "CLAUDE.md"), "utf8")).toBe(
        "private destination",
      );
      expect(await readFile(join(root, cursor), "utf8")).toBe("private cursor");
      expect((await readdir(root)).sort()).toEqual([
        ".cursor",
        "AGENTS.md",
        "CLAUDE.md",
      ]);
      expect(await readdir(join(root, ".cursor", "rules"))).toEqual([
        "ctxwise.mdc",
      ]);
    });
  });
  it("refuses a Cursor-only conflict before creating missing files", async () => {
    await withTempDir("ctxwise-cursor-", async (root) => {
      await writeFile(join(root, "AGENTS.md"), "canonical");
      const opts = { projectRoot: root, targets };
      const preview = await syncAgentGuidance({ ...opts, dryRun: true });
      expect(preview.writtenTargets.map((t) => t.action)).toEqual([
        "create",
        "create",
      ]);
      expect(await readdir(root)).toEqual(["AGENTS.md"]);
      await mkdir(join(root, ".cursor", "rules"), { recursive: true });
      await writeFile(join(root, cursor), "custom");
      await expect(syncAgentGuidance(opts)).rejects.toThrow(/ctxwise\.mdc/);
      expect((await readdir(root)).sort()).toEqual([".cursor", "AGENTS.md"]);
    });
  });
  it("backs up rewritten files without clobbering older backups, and repeats without changes", async () => {
    await withTempDir("ctxwise-backups-", async (root) => {
      const sources = new Map([
        ["AGENTS.md", "a\n\n\nb\n"],
        ["CLAUDE.md", "independent preferences"],
        [cursor, "custom cursor rule"],
      ]);
      await mkdir(join(root, ".cursor", "rules"), { recursive: true });
      for (const [path, content] of sources)
        await writeFile(join(root, path), content);
      await writeFile(join(root, "AGENTS.md.bak"), "older");
      const opts = { projectRoot: root, targets, compress: true };
      const result = await syncAgentGuidance({ ...opts, from: "agents" });
      expect(result.conflicts).toEqual([]);
      expect(result.writtenTargets).toHaveLength(3);
      for (const target of result.writtenTargets) {
        expect(target.action).toBe("replace");
        expect(target.backupPath).toBeTruthy();
        expect(await readFile(join(root, target.backupPath!), "utf8")).toBe(
          sources.get(target.path),
        );
        expect(await readFile(join(root, target.path), "utf8")).toContain(
          "a\n\nb\n",
        );
      }
      expect(await readFile(join(root, "AGENTS.md.bak"), "utf8")).toBe("older");
      const before = await readdir(root, { recursive: true });
      const repeat = await syncAgentGuidance(opts);
      expect(repeat.writtenTargets.map((t) => t.action)).toEqual([
        "unchanged",
        "unchanged",
        "unchanged",
      ]);
      expect(await readdir(root, { recursive: true })).toEqual(before);
    });
  });
});
