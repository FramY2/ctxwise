import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  analyzeImpact,
  analyzeRootGuidance,
  renderImpactMarkdown,
  renderImpactText,
} from "../../src/impact.js";
import { withTempDir } from "../support/temp.js";

function git(root: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.hooksPath=empty-hooks",
      ...args,
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  ).trim();
}

async function commit(root: string, files: Record<string, string | Buffer>) {
  for (const [name, data] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }
  git(root, "add", "--all");
  git(root, "commit", "-qm", "fixture");
  return git(root, "rev-parse", "HEAD");
}

function fixture(run: (root: string) => Promise<void>) {
  return withTempDir("ctxwise-impact-", async (root) => {
    git(root, "init", "-q");
    await run(root);
  });
}

describe("Context Impact", () => {
  it(
    "compares verified in-memory root documents exactly like committed files",
    () =>
      fixture(async (projectRoot) => {
        const before = Buffer.from("abc\n".repeat(8150));
        const after = Buffer.from("abc\n".repeat(8300));
        const base = await commit(projectRoot, { "AGENTS.md": before });
        const head = await commit(projectRoot, { "AGENTS.md": after });
        const fromGit = await analyzeImpact({ projectRoot, base, head });
        const fromMemory = analyzeRootGuidance({ base, head, before, after });
        expect(fromMemory).toEqual(fromGit);
        expect(fromMemory.scopes[0]?.after.omittedBytes).toBe(432);
        expect(
          analyzeRootGuidance({ base, head, before, after: before }).scopes,
        ).toEqual([]);
        expect(() =>
          analyzeRootGuidance({ base: "bad-label", head, before, after }),
        ).toThrow(/revision/i);
        for (const invalid of [
          Buffer.from([255]),
          Buffer.from([0]),
          Buffer.alloc(1048577, 97),
        ]) {
          expect(() =>
            analyzeRootGuidance({ base, head, before, after: invalid }),
          ).toThrow(/document/i);
        }
      }),
    15000,
  );
  it(
    "ignores empty shadowed placeholders until they contain actual guidance",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, {
          "pkg/AGENTS.override.md": "selected",
        });
        const blank = await commit(projectRoot, {
          "pkg/AGENTS.md": "  \t\n",
        });
        const emptyReport = await analyzeImpact({ projectRoot, base });
        expect(emptyReport.hasRegressions).toBe(false);
        expect(emptyReport.scopes[0]?.after.documents[1]).toMatchObject({
          status: "empty",
          bytes: 4,
          loadedBytes: 0,
        });
        await commit(projectRoot, { "pkg/AGENTS.md": "test the API" });
        const changed = await analyzeImpact({ projectRoot, base: blank });
        expect(changed.hasRegressions).toBe(true);
        expect(changed.scopes[0]?.reasons).toContain("newly-shadowed");
      }),
    15000,
  );
  it(
    "counts a newly invisible file even if the hidden byte total falls",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, {
          "AGENTS.md": "root",
          "pkg/AGENTS.md": "abcdefghij",
        });
        const head = await commit(projectRoot, {
          "AGENTS.md": "0123456789",
          "pkg/AGENTS.md": "abc",
        });
        const forward = await analyzeImpact({
          projectRoot,
          base,
          head,
          maxBytes: 10,
        });
        expect(forward.scopes.find((s) => s.directory === "pkg")).toMatchObject(
          {
            before: { omittedBytes: 4 },
            after: { omittedBytes: 3 },
            regression: true,
            fix: false,
            reasons: ["newly-excluded"],
          },
        );
        const backward = await analyzeImpact({
          projectRoot,
          base: head,
          head: base,
          maxBytes: 10,
        });
        expect(
          backward.scopes.find((s) => s.directory === "pkg"),
        ).toMatchObject({
          regression: false,
          fix: true,
          reasons: ["visibility-restored"],
        });
      }),
    15000,
  );
  it(
    "finds regressions in unchanged descendants, counts UTF-8 bytes and keeps the checkout private",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, {
          "AGENTS.md": "é",
          "packages/a/AGENTS.md": "AB\nCDEF",
          "packages/b/AGENTS.md": "B",
        });
        const head = await commit(projectRoot, { "AGENTS.md": "ééé" });
        await writeFile(join(projectRoot, "AGENTS.md"), "DIRTY-SECRET");
        const report = await analyzeImpact({ projectRoot, base, maxBytes: 9 });
        expect(report).toMatchObject({
          base,
          head,
          maxBytes: 9,
          coverage: "complete",
          hasRegressions: true,
          hasFixes: false,
          summary: {
            scopes: 3,
            changed: 3,
            regressions: 1,
            fixes: 0,
            unknown: 0,
          },
        });
        const child = report.scopes.find(
          (scope) => scope.directory === "packages/a",
        )!;
        expect(child).toMatchObject({
          regression: true,
          fix: false,
          before: { usedBytes: 9, omittedBytes: 0 },
          after: { usedBytes: 9, omittedBytes: 4 },
        });
        expect(child.after.documents[1]).toMatchObject({
          path: "packages/a/AGENTS.md",
          bytes: 7,
          loadedBytes: 3,
          firstOmittedLine: 2,
          status: "truncated",
        });
        const text = renderImpactText(report);
        const markdown = renderImpactMarkdown(report);
        for (const result of [text, markdown]) {
          expect(result).toContain("packages/a/AGENTS.md");
          expect(result).toMatch(/line 2/i);
          expect(result).toMatch(/regression/i);
          expect(result).toContain("1 regression ·");
          expect(result).toContain("4 more bytes omitted");
          expect(result).not.toContain("more-omitted");
        }
        expect(JSON.stringify([report, text, markdown])).not.toMatch(
          /DIRTY-SECRET|CDEF|é|ctxwise-impact-/,
        );
        expect(await readFile(join(projectRoot, "AGENTS.md"), "utf8")).toBe(
          "DIRTY-SECRET",
        );
        const reverse = await analyzeImpact({
          projectRoot,
          base: "HEAD",
          head: "HEAD~1",
          maxBytes: 9,
        });
        expect(reverse).toMatchObject({
          head: base,
          hasRegressions: false,
          hasFixes: true,
        });
        expect(reverse.summary.fixes).toBe(1);
      }),
    15000,
  );

  it(
    "exposes shadowing, fallback restoration, zero budget and entirely omitted guidance",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, {
          "AGENTS.md": "abc",
          "pkg/TEAM.md": "team",
        });
        await commit(projectRoot, { "pkg/AGENTS.override.md": "new" });
        const options = { projectRoot, base, fallbackFilenames: ["TEAM.md"] };
        const report = await analyzeImpact(options);
        expect(report.maxBytes).toBe(32768);
        expect(report.summary).toMatchObject({
          scopes: 2,
          changed: 1,
          regressions: 1,
        });
        expect(report.scopes[0]?.after.documents).toMatchObject([
          { status: "full" },
          { path: "pkg/AGENTS.override.md", status: "full" },
          { path: "pkg/TEAM.md", status: "shadowed", loadedBytes: 0 },
        ]);
        const reverse = await analyzeImpact({
          ...options,
          base: "HEAD",
          head: base,
        });
        expect(reverse).toMatchObject({
          hasFixes: true,
          hasRegressions: false,
        });
        const zero = await analyzeImpact({ ...options, maxBytes: 0 });
        expect(zero).toMatchObject({
          maxBytes: 0,
          hasRegressions: false,
          hasFixes: false,
        });
        expect(zero.scopes[0]?.after.usedBytes).toBe(0);
        const capped = await analyzeImpact({ ...options, maxBytes: 3 });
        expect(capped.scopes[0]?.after.documents[1]).toMatchObject({
          status: "excluded",
          loadedBytes: 0,
          firstOmittedLine: 1,
        });
      }),
    20000,
  );

  it(
    "ignores unrelated edits, detects same-length edits and distinguishes deletion from a fix",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, {
          "AGENTS.md": "old",
          "src/index": "1",
        });
        await commit(projectRoot, { "src/index": "2" });
        const unchanged = await analyzeImpact({ projectRoot, base });
        expect(unchanged.scopes).toEqual([]);
        expect(unchanged.summary.scopes).toBe(1);
        const head = await commit(projectRoot, { "AGENTS.md": "new" });
        const edited = await analyzeImpact({ projectRoot, base });
        expect(edited.scopes[0]?.changedPaths).toEqual(["AGENTS.md"]);
        expect(renderImpactText(edited)).toContain("AGENTS.md");
        expect(edited.summary).toMatchObject({
          changed: 1,
          regressions: 0,
          fixes: 0,
        });
        git(projectRoot, "rm", "--cached", "AGENTS.md");
        git(projectRoot, "commit", "-qm", "remove guidance");
        const removed = await analyzeImpact({ projectRoot, base: head });
        expect(removed).toMatchObject({
          hasRegressions: true,
          hasFixes: false,
        });
      }),
    20000,
  );

  it(
    "withholds comparisons on unsafe, binary, malformed or oversized guidance, including symlinks",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, { "AGENTS.md": "   \n" });
        await commit(projectRoot, {
          "bin/AGENTS.md": Buffer.from("SECRET\0other"),
          "invalid/AGENTS.md": Buffer.from([255, 254]),
          "big/AGENTS.md": Buffer.alloc(1024 * 1024 + 1, 120),
          "ok/AGENTS.md": "abc",
        });
        const oid = git(projectRoot, "rev-parse", "HEAD:bin/AGENTS.md");
        git(
          projectRoot,
          "update-index",
          "--add",
          "--cacheinfo",
          `120000,${oid},link/AGENTS.md`,
        );
        git(projectRoot, "commit", "-qm", "symbolic link");
        const report = await analyzeImpact({ projectRoot, base, maxBytes: 2 });
        expect(report).toMatchObject({
          coverage: "unknown",
          summary: { unknown: 4, regressions: 1 },
        });
        expect(
          report.scopes.find((scope) => scope.directory === "ok")?.after
            .documents,
        ).toMatchObject([
          { status: "empty", loadedBytes: 0 },
          { status: "truncated", loadedBytes: 2 },
        ]);
        expect(JSON.stringify(report)).not.toContain("SECRET");
        expect(renderImpactMarkdown(report)).toContain("unknown");
      }),
    15000,
  );

  it(
    "retains raw byte offsets, whitespace exclusions and newly hidden guidance",
    () =>
      fixture(async (projectRoot) => {
        const base = await commit(projectRoot, {
          "hidden/AGENTS.override.md": "a",
          "mixed/AGENTS.md": "a",
          "mixed/x/AGENTS.md": "abc",
        });
        await commit(projectRoot, {
          "hidden/AGENTS.md": "hidden content",
          "mixed/AGENTS.md": "a\n😀",
          "spaces/AGENTS.md": "   abc",
          "spaces/child/AGENTS.md": "abc",
          "folder`name/AGENTS.md": "abc",
        });
        const report = await analyzeImpact({ projectRoot, base, maxBytes: 3 });
        const find = (name: string) =>
          report.scopes.find((scope) => scope.directory === name)!;
        expect(find("hidden").reasons).toContain("newly-shadowed");
        expect(find("mixed").after.documents[0]).toMatchObject({
          bytes: 6,
          loadedBytes: 3,
          firstOmittedLine: 2,
          status: "truncated",
        });
        expect(find("spaces/child").after).toMatchObject({
          usedBytes: 3,
          omittedBytes: 6,
          documents: [
            { status: "excluded", loadedBytes: 0 },
            { status: "full", loadedBytes: 3 },
          ],
        });
        expect(renderImpactMarkdown(report)).toContain("folder%60name");
        expect(renderImpactMarkdown(report)).not.toContain("hidden content");
      }),
    15000,
  );

  it(
    "bounds human summaries while retaining all affected scopes in JSON",
    () =>
      fixture(async (projectRoot) => {
        const files = Object.fromEntries(
          Array.from({ length: 42 }, (_, i) => [`dir-${i}/AGENTS.md`, "abc"]),
        );
        const base = await commit(projectRoot, { "AGENTS.md": "a", ...files });
        await commit(projectRoot, { "AGENTS.md": "ab" });
        const report = await analyzeImpact({ projectRoot, base, maxBytes: 4 });
        expect(report.scopes).toHaveLength(43);
        expect(report.summary.regressions).toBe(42);
        expect(renderImpactMarkdown(report)).toContain(
          "further scopes in JSON",
        );
      }),
    15000,
  );

  it("rejects unsafe inputs and suppresses raw Git errors", async () => {
    const options = { projectRoot: ".", base: "HEAD" };
    for (const base of [
      "--help",
      "HEAD:a",
      "main..branch",
      "@{1}",
      "a\nb",
      "x".repeat(300),
    ]) {
      await expect(analyzeImpact({ ...options, base })).rejects.toThrow(
        /revision/i,
      );
    }
    for (const name of ["../a", "C:\\path", "foo/bar", "a\nb", "..", ""]) {
      await expect(
        analyzeImpact({ ...options, fallbackFilenames: [name] }),
      ).rejects.toThrow(/filename/i);
    }
    await expect(analyzeImpact({ ...options, maxBytes: -1 })).rejects.toThrow(
      /maxBytes/,
    );
    await fixture(async (projectRoot) => {
      await expect(
        analyzeImpact({ projectRoot, base: "private-name" }),
      ).rejects.toThrow(/^((?!private-name|fatal:|ctxwise-impact-).)*$/i);
    });
  });
});
