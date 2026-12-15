import { execFile, execFileSync } from "node:child_process";
import { mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { withTempDir } from "../support/temp.js";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const tsx = fileURLToPath(
  new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url),
);
function run(cwd: string, ...args: string[]) {
  return exec(process.execPath, [tsx, cli, ...args], {
    cwd,
    timeout: 15_000,
    windowsHide: true,
    env: {
      ...process.env,
      CODEX_HOME: join(cwd, "empty-home"),
      CLAUDE_CONFIG_DIR: join(cwd, "empty-claude"),
    },
  });
}
describe("Review commands", { timeout: 40_000 }, () => {
  it("validates the original Codex home before expansion and honors an explicit local override", async () => {
    await withTempDir("ctxwise-env-home-", async (cwd) => {
      const options = {
        cwd,
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          CODEX_HOME: "  ",
          CLAUDE_CONFIG_DIR: join(cwd, "claude"),
        },
      };
      const args = [tsx, cli, "audit", "--project", ".", "--json"];
      await expect(exec(process.execPath, args, options)).rejects.toMatchObject(
        {
          code: 1,
          stderr: expect.stringContaining("Codex home must be"),
        },
      );
      await mkdir(join(cwd, "selected"));
      await writeFile(
        join(cwd, "selected", "config.toml"),
        "[mcp_servers.expected]\n",
      );
      const report = await exec(
        process.execPath,
        [...args, "--codex-home", "./selected"],
        options,
      );
      expect(JSON.parse(report.stdout).mcpServers).toEqual(["expected"]);
    });
  });
  it("allows a pipeline reader to close early without hiding other output failures", async () => {
    const simulate = (code: string) =>
      exec(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `process.argv = ["node", "ctxwise", "preset"];
           await import("./src/cli.ts");
           process.stdout.emit("error", Object.assign(new Error("reader closed"), {code: ${JSON.stringify(code)}}));`,
        ],
        { cwd: join(import.meta.dirname, "../.."), timeout: 15_000 },
      );
    expect((await simulate("EPIPE")).stderr).toBe("");
    await expect(simulate("EIO")).rejects.toMatchObject({ code: 1 });
  });
  it("reports new omissions in an untouched directory and ignores dirty files", async () => {
    await withTempDir("ctxwise-review-", async (root) => {
      const git = (...args: string[]) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.hooksPath=disabled-hooks",
            ...args,
          ],
          { cwd: root, windowsHide: true, encoding: "utf8" },
        ).trim();
      git("init", "--quiet");
      await mkdir(join(root, "api"));
      await writeFile(join(root, "AGENTS.md"), "a".repeat(12));
      await writeFile(join(root, "api", "AGENTS.md"), "b".repeat(8));
      git("add", "AGENTS.md", "api/AGENTS.md");
      git("commit", "-qm", "Before");
      const base = git("rev-parse", "HEAD");
      await writeFile(join(root, "AGENTS.md"), "a".repeat(16));
      git("commit", "-qam", "After");
      await writeFile(join(root, "AGENTS.md"), "Do not include this text");
      const args = ["impact", "--base", base, "--max-bytes", "20"];
      const { stdout } = await run(root, ...args, "--json");
      expect(stdout).not.toContain("Do not include");
      expect(JSON.parse(stdout)).toMatchObject({
        coverage: "complete",
        hasRegressions: true,
        scopes: expect.arrayContaining([
          expect.objectContaining({
            directory: "api",
            regression: true,
            after: expect.objectContaining({ omittedBytes: 4 }),
          }),
        ]),
      });
      await expect(
        run(root, ...args, "--markdown", "--fail-on-regression"),
      ).rejects.toMatchObject({
        code: 2,
        stdout: expect.stringContaining("api"),
      });
      await expect(
        run(root, ...args, "--json", "--markdown"),
      ).rejects.toMatchObject({ code: 1 });
      await expect(
        run(root, ...args, "--max-bytes", "-5"),
      ).rejects.toMatchObject({ code: 1 });
      const fixed = await run(
        root,
        "impact",
        "--base",
        "HEAD",
        "--head",
        base,
        "--max-bytes",
        "20",
        "--fail-on-regression",
        "--json",
      );
      expect(JSON.parse(fixed.stdout)).toMatchObject({
        hasRegressions: false,
        hasFixes: true,
      });
    });
  });
  it("compares saved tools without config probes and enforces a recovery tool", async () => {
    await withTempDir("ctxwise-tools-", async (root) => {
      await writeFile(
        join(root, "base.json"),
        JSON.stringify({ tools: [{ name: "read" }, { name: "restore" }] }),
      );
      await writeFile(
        join(root, "pr.json"),
        JSON.stringify({ result: { tools: [{ name: "read" }] } }),
      );
      const args = [
        "mcp-compare",
        "base.json",
        "pr.json",
        "--must-keep",
        "read",
      ];
      await expect(
        run(root, ...args, "--must-keep", "restore", "--json"),
      ).rejects.toMatchObject({
        code: 2,
        stdout: expect.stringContaining("restore"),
      });
      expect((await run(root, ...args)).stdout).toContain("restore");
      await writeFile(join(root, "bad.json"), "invalid-private-test-data");
      await expect(
        run(root, "mcp-compare", "base.json", "bad.json"),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.not.stringContaining("invalid-private-test-data"),
      });
    });
  });
  it("rejects oversized, non-file or malformed UTF-8 manifests without disclosing their contents", async () => {
    await withTempDir("ctxwise-manifests-", async (root) => {
      await writeFile(join(root, "safe.json"), '{"tools":[]}');
      await writeFile(join(root, "large.json"), "");
      await truncate(join(root, "large.json"), 16 * 1024 * 1024 + 1);
      await writeFile(
        join(root, "encoding.json"),
        Buffer.concat([
          Buffer.from('{"tools":[{"name":"read","description":"private-'),
          Buffer.from([255]),
          Buffer.from('"}]}'),
        ]),
      );
      for (const bad of [".", "large.json", "encoding.json"]) {
        await expect(
          run(root, "mcp-compare", "safe.json", bad),
        ).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("Cannot read MCP manifest"),
        });
      }
    });
  });
  it("keeps literal env values out of xray, prune and Codex wrapper output", async () => {
    await withTempDir("ctxwise-share-", async (root) => {
      await writeFile(
        join(root, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            demo: {
              command: "node",
              args: ["demo.mjs"],
              env: { DEMO_KEY: "private-demo-sentinel" },
            },
          },
        }),
      );
      for (const command of ["mcp-xray", "mcp-prune"]) {
        const { stdout } = await run(root, command, "--json");
        expect(stdout).not.toContain("private-demo-sentinel");
        expect(JSON.parse(stdout)).toMatchObject({ coverage: "unknown" });
      }
      const { stdout } = await run(root, "mcp-wrap", "--format", "toml");
      expect(stdout).toContain("mcp_servers");
      expect(stdout).toContain("@framy2/mcp-diet@0.3.1");
      expect(stdout).not.toContain("private-demo-sentinel");
      const out = await run(root, "mcp-wrap", "--format", "vscode");
      expect(JSON.parse(out.stdout).servers.demo.command).toBe("npx");
    });
  });
  it("explains conflicts and preserves the previous destination on explicit sync", async () => {
    await withTempDir("ctxwise-sync-cli-", async (root) => {
      await writeFile(join(root, "AGENTS.md"), "Project instructions\n");
      await writeFile(join(root, "CLAUDE.md"), "Different guidance\n");
      const { stdout } = await run(root, "sync", "--dry-run");
      expect(stdout).toContain("--from");
      await expect(run(root, "sync")).rejects.toMatchObject({ code: 1 });
      const result = JSON.parse(
        (await run(root, "sync", "--from", "agents", "--json")).stdout,
      );
      const backup = result.writtenTargets.find(
        (target: { path: string }) => target.path === "CLAUDE.md",
      ).backupPath;
      expect(await readFile(join(root, backup), "utf8")).toBe(
        "Different guidance\n",
      );
    });
  });
});
