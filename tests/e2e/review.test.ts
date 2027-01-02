import { execFile, execFileSync } from "node:child_process";
import {
  mkdir,
  readdir,
  readFile,
  truncate,
  writeFile,
} from "node:fs/promises";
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
  it("applies and checks the Nuxt preset in the same nested app", async () => {
    await withTempDir("ctxwise-nuxt-cli-", async (repo) => {
      const app = join(repo, "nuxt-demo");
      await mkdir(join(repo, ".git"));
      await mkdir(join(app, "pages"), { recursive: true });
      await writeFile(join(repo, "AGENTS.md"), "Parent instructions\n");
      await writeFile(
        join(repo, "ctxwise.budget.yaml"),
        "version: 1\nmaxKnownTokens: 1\n",
      );
      const config = "export default defineNuxtConfig({ ssr: true })\n";
      await writeFile(join(app, "nuxt.config.ts"), config);
      await writeFile(
        join(app, "pages", "index.vue"),
        '<script setup lang="ts">const { data } = await useFetch("/api/items")</script>\n',
      );
      await run(
        repo,
        "preset",
        "nuxt-vue",
        "--with-guidance",
        "--project",
        "./nuxt-demo",
      );
      const guide = await readFile(join(app, "AGENTS.md"), "utf8");
      expect(await readFile(join(app, "CLAUDE.md"), "utf8")).toBe(guide);
      expect(guide).toContain("useState");
      expect(await readFile(join(app, "nuxt.config.ts"), "utf8")).toBe(config);
      const known = Math.ceil(guide.length / 4);
      for (const [cwd, project] of [
        [repo, "./nuxt-demo"],
        [app, "."],
      ] as const) {
        const { stdout } = await run(
          cwd,
          "budget",
          "--project",
          project,
          "--json",
          "--fail-on-exceed",
        );
        expect(JSON.parse(stdout)).toMatchObject({
          policy: "ctxwise.budget.yaml",
          limits: {
            maxKnownTokens: 2600,
            maxContributorTokens: 950,
            unknown: "warn",
          },
          status: "within-budget",
          estimatedKnownStartupTokens: known,
          agentBreakdown: {
            agents: { codex: known, claude: known, cursor: 0 },
          },
          unknownSurfaces: { total: 0 },
        });
      }
      // Without an explicit root, the parent policy still governs the repo.
      await expect(
        run(app, "budget", "--fail-on-exceed"),
      ).rejects.toMatchObject({
        code: 2,
      });
    });
  });

  it("uses a nested policy with or without the parent's Codex guidance", async () => {
    await withTempDir("ctxwise-policy-scope-", async (repo) => {
      const app = join(repo, "app");
      await mkdir(join(repo, ".git"));
      await mkdir(app);
      await writeFile(join(repo, "AGENTS.md"), "r".repeat(40));
      await writeFile(join(app, "AGENTS.md"), "a".repeat(20));
      await writeFile(
        join(app, "ctxwise.budget.yaml"),
        "version: 1\nmaxKnownTokens: 12\n",
      );
      const args = ["budget", "--agent", "codex", "--json"];
      const scoped = await run(
        app,
        ...args,
        "--project",
        ".",
        "--fail-on-exceed",
      );
      expect(JSON.parse(scoped.stdout)).toMatchObject({
        status: "within-budget",
        estimatedKnownStartupTokens: 5,
      });
      const inherited = await run(
        app,
        ...args,
        "--policy",
        "./ctxwise.budget.yaml",
      );
      expect(JSON.parse(inherited.stdout)).toMatchObject({
        status: "over-budget",
        estimatedKnownStartupTokens: 15,
        limits: { maxKnownTokens: 12 },
        policy: "app/ctxwise.budget.yaml",
      });
    });
  });

  it("points a nested budget check at --project without suggesting a write", async () => {
    await withTempDir("ctxwise-nuxt-policy-", async (repo) => {
      await mkdir(join(repo, ".git"));
      await run(repo, "preset", "nuxt-vue", "--project", "app");
      const check = run(join(repo, "app"), "budget");
      await expect(check).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("--project"),
      });
      await expect(check).rejects.toMatchObject({
        stderr: expect.not.stringContaining("ctxwise init"),
      });
    });
  });

  it.each([
    ["AGENTS.md", ["init"]],
    ["CLAUDE.md", ["preset", "nuxt-vue", "--with-guidance"]],
    ["ctxwise.budget.yaml", ["preset", "nuxt-vue"]],
  ] as const)(
    "preserves an auto-detected parent's %s before writing any file",
    async (name, args) => {
      await withTempDir("ctxwise-nuxt-parent-", async (repo) => {
        const app = join(repo, "app");
        await mkdir(join(repo, ".git"));
        await mkdir(app);
        await writeFile(join(repo, name), "Keep this parent file.\n");
        const before = await readdir(repo);
        await expect(run(app, ...args)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("--project"),
        });
        expect(await readdir(repo)).toEqual(before);
        expect(await readFile(join(repo, name), "utf8")).toBe(
          "Keep this parent file.\n",
        );
        expect(await readdir(app)).toEqual([]);
      });
    },
  );

  it("still replaces files when init runs from the project root", async () => {
    await withTempDir("ctxwise-nuxt-root-", async (repo) => {
      await mkdir(join(repo, ".git"));
      for (const name of ["AGENTS.md", "CLAUDE.md", "ctxwise.budget.yaml"]) {
        await writeFile(join(repo, name), "Replace this file.\n");
      }
      await run(repo, "init", "nuxt-vue");
      for (const name of ["AGENTS.md", "CLAUDE.md", "ctxwise.budget.yaml"]) {
        expect(await readFile(join(repo, name), "utf8")).not.toContain(
          "Replace this file.",
        );
      }
    });
  });

  // A backslash is an ordinary filename character outside Windows.
  it.skipIf(process.platform === "win32")(
    "protects the parent when the directory name starts with two dots",
    async () => {
      await withTempDir("ctxwise-nuxt-dots-", async (repo) => {
        const app = join(repo, "..\\app");
        await mkdir(join(repo, ".git"));
        await mkdir(app);
        await writeFile(join(repo, "AGENTS.md"), "Keep this parent file.\n");
        // Homes reject a backslash in their path, so keep them outside the app.
        const init = exec(process.execPath, [tsx, cli, "init"], {
          cwd: app,
          timeout: 15_000,
          env: {
            ...process.env,
            CODEX_HOME: join(repo, "empty-home"),
            CLAUDE_CONFIG_DIR: join(repo, "empty-claude"),
          },
        });
        await expect(init).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("--project"),
        });
        expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toBe(
          "Keep this parent file.\n",
        );
      });
    },
  );

  it("only checks the files an implicit parent preset would write", async () => {
    await withTempDir("ctxwise-nuxt-policy-only-", async (repo) => {
      await mkdir(join(repo, ".git"));
      await mkdir(join(repo, "app"));
      await writeFile(join(repo, "AGENTS.md"), "Parent guidance\n");
      await run(join(repo, "app"), "init", "nuxt-vue", "--no-guidance");
      expect(await readFile(join(repo, "AGENTS.md"), "utf8")).toBe(
        "Parent guidance\n",
      );
      expect(
        await readFile(join(repo, "ctxwise.budget.yaml"), "utf8"),
      ).toContain("maxKnownTokens: 2600");
    });
  });

  it("warns or blocks on active Claude and Cursor schemas without probing them", async () => {
    await withTempDir("ctxwise-nuxt-mcp-", async (app) => {
      await run(app, "preset", "nuxt-vue", "--project", ".");
      await mkdir(join(app, ".cursor"));
      const active = { command: "synthetic-never-launched" };
      await writeFile(
        join(app, ".mcp.json"),
        JSON.stringify({
          mcpServers: { docs: active, disabled: { ...active, disabled: true } },
        }),
      );
      await writeFile(
        join(app, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            docs: active,
            test: active,
            off: { ...active, enabled: false },
          },
        }),
      );
      const args = ["budget", "--project", ".", "--json", "--fail-on-exceed"];
      const warn = await run(app, ...args);
      expect(JSON.parse(warn.stdout)).toMatchObject({
        status: "within-budget",
        unknownSurfaces: { mcpToolSchemaSurfaces: 3, total: 3 },
        summary: { blocking: 0 },
      });
      expect(warn.stdout).not.toContain(active.command);
      const strict = [...args, "--unknown", "fail"];
      for (const agent of ["claude", "cursor", "all"]) {
        await expect(
          run(app, ...strict, "--agent", agent),
        ).rejects.toMatchObject({
          code: 2,
          stdout: expect.stringContaining("unknown-surfaces"),
        });
      }
      const codex = await run(app, ...strict, "--agent", "codex");
      expect(JSON.parse(codex.stdout).unknownSurfaces.total).toBe(0);
    });
  });

  it("applies mcp-server-dev to malformed and BOM-prefixed inventories", async () => {
    await withTempDir("ctxwise-strict-mcp-", async (app) => {
      await run(app, "preset", "mcp-server-dev", "--project", ".");
      await mkdir(join(app, ".cursor"));
      await writeFile(
        join(app, ".mcp.json"),
        '{"mcpServers":{"private-opaque":',
      );
      await writeFile(
        join(app, ".cursor/mcp.json"),
        '\uFEFF{"mcpServers":{"one":{},"two":{}}}',
      );
      const args = ["budget", "--project", ".", "--json"];
      const info = await run(app, ...args);
      expect(info.stdout).not.toContain("private-opaque");
      expect(JSON.parse(info.stdout)).toMatchObject({
        limits: { unknown: "fail" },
        status: "unknown",
        unknownSurfaces: {
          configProfileSources: 1,
          mcpToolSchemaSurfaces: 2,
          total: 3,
        },
        summary: { blocking: 1 },
      });
      for (const agent of ["claude", "cursor", "all"]) {
        await expect(
          run(app, ...args, "--agent", agent, "--fail-on-exceed"),
        ).rejects.toMatchObject({
          code: 2,
          stdout: expect.stringContaining("unknown-surfaces"),
        });
      }
      const warn = await run(
        app,
        ...args,
        "--unknown",
        "warn",
        "--fail-on-exceed",
      );
      expect(JSON.parse(warn.stdout)).toMatchObject({
        status: "within-budget",
        unknownSurfaces: { total: 3 },
        summary: { blocking: 0 },
      });
    });
  });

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
