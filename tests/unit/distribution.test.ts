import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
const root = resolve(import.meta.dirname, "../..");
const read = (file: string) => readFile(resolve(root, file), "utf8");
const manifest = async (path: string) => JSON.parse(await read(path));
describe("Release surface", () => {
  it("ships a skills-only, desktop execution plugin with both listing icons", async () => {
    const plugin = await manifest("plugins/ctxwise/.codex-plugin/plugin.json");
    expect(plugin.requires_local_executor).toBe(true);
    expect(plugin.mcpServers).toBeUndefined();
    expect(plugin.hooks).toBeUndefined();
    expect(plugin.interface.shortDescription.length).toBeLessThanOrEqual(30);
    for (const field of ["logo", "composerIcon"]) {
      expect(plugin.interface[field]).toMatch(/^\.\/assets\/[^/]+\.svg$/);
      expect(
        await read("plugins/ctxwise/" + plugin.interface[field]),
      ).toContain('viewBox="0 0 256 256"');
    }
  });
  it("uses the same version across CLI and plugin metadata and supports the locked Node runtime", async () => {
    const pkg = await manifest("package.json");
    const lock = await manifest("package-lock.json");
    expect(pkg.engines.node).toBe(
      lock.packages["node_modules/commander"].engines.node,
    );
    expect(lock.packages[""].engines).toEqual(pkg.engines);
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    for (const file of [
      ".claude-plugin/plugin.json",
      "plugins/ctxwise/.codex-plugin/plugin.json",
      "editors/vscode/package.json",
    ])
      expect((await manifest(file)).version).toBe(pkg.version);
    const marketplace = await manifest(".claude-plugin/marketplace.json");
    expect(marketplace.metadata.version).toBe(pkg.version);
    expect(marketplace.plugins[0].version).toBe(pkg.version);
    const ci = parse(await read(".github/workflows/ci.yml"));
    expect(ci.jobs.quality.steps[0].with["persist-credentials"]).toBe(false);
    expect(ci.jobs.quality.strategy.matrix.node).not.toContain(20);
    expect(
      ci.jobs.quality.steps.some(
        (step: { uses?: string }) => step.uses === "./",
      ),
    ).toBe(true);
  });
  it("runs the required CodeQL analysis on fork PRs without executing the project", async () => {
    const workflow = parse(await read(".github/workflows/codeql.yml"));
    // Filtering by file or using the base-branch event can strand fork PRs.
    expect(workflow.on.pull_request).toEqual({ branches: ["main"] });
    expect(workflow.on).not.toHaveProperty("pull_request_target");
    expect(workflow.on.push.branches).toContain("main");
    expect(workflow.on.schedule).toHaveLength(1);

    const job = workflow.jobs.analyze;
    expect(job.name).toBe("Analyze (${{ matrix.language }})");
    expect(job.strategy.matrix.language).toEqual(
      expect.arrayContaining(["javascript-typescript", "actions"]),
    );
    for (const stage of [job, ...job.steps]) {
      expect(stage.if).toBeUndefined();
      expect(stage["continue-on-error"] ?? false).toBe(false);
    }
    expect(job.permissions).toEqual({
      contents: "read",
      "security-events": "write",
    });
    const [checkout, init, analyze] = job.steps;
    expect(job.steps).toHaveLength(3);
    expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(checkout.with["persist-credentials"]).toBe(false);
    expect(checkout.with.ref).toBeUndefined();
    expect(init.uses).toMatch(/^github\/codeql-action\/init@[a-f0-9]{40}$/);
    expect(init.with.languages).toBe("${{ matrix.language }}");
    expect(init.with["build-mode"]).toBe("none");
    expect(init.with.queries).toBe("security-extended");
    expect(parse(init.with.config)["threat-models"]).toBe("local");
    expect(analyze.uses).toBe(init.uses.replace("/init@", "/analyze@"));
    expect(analyze.with.category).toBe("/language:${{ matrix.language }}");
    expect(analyze.with.upload ?? "always").toBe("always");
    expect(analyze.with["wait-for-processing"] ?? true).toBe(true);
  });
  it("ships only reviewed brand files and avoids copying a local assets directory", async () => {
    const pkg = await manifest("package.json");
    expect(pkg.files).not.toContain("assets");
    expect(pkg.files).toContain("assets/brand/ctxwise-mark.svg");
    expect(pkg.files).toContain("examples/mcp");
    expect(pkg.files).toContain("scripts/run-action.mjs");
  });
});
