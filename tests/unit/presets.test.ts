import { lstat, readdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import {
  applyPresetToProject,
  listBuiltInPresets,
  parsePresetYaml,
  PRESET_ALIASES,
  renderPresetGuidanceMarkdown,
  resolvePresetName,
} from "../../src/presets.js";
import { withTempDir } from "../support/temp.js";

describe("Community Stack Presets", () => {
  it("lists all built-in stack presets with valid schemas", async () => {
    const presets = await listBuiltInPresets();
    expect(presets.length).toBeGreaterThanOrEqual(6);
    const names = presets.map((p) => p.name);
    expect(names).toContain("nextjs-typescript");
    expect(names).toContain("python-fastapi");
    expect(names).toContain("rust-cargo");
    expect(names).toContain("tauri-rust");
    expect(names).toContain("mcp-server-dev");
  });

  it("writes the Nuxt 3 budget and SSR guidance for both agents", async () => {
    await withTempDir("ctxwise-nuxt-", async (projectRoot) => {
      const { budgetPath } = await applyPresetToProject({
        projectRoot,
        presetName: "nuxt-vue",
        writeGuidance: true,
      });

      expect(parseYaml(await readFile(budgetPath, "utf8"))).toEqual({
        version: 1,
        maxKnownTokens: 2600,
        maxContributorTokens: 950,
        unknown: "warn",
      });

      for (const name of ["AGENTS.md", "CLAUDE.md"]) {
        const guidance = await readFile(join(projectRoot, name), "utf8");
        expect(guidance).toContain("Nuxt 3 + Vue 3 + TypeScript");
        expect(guidance).toContain("useFetch");
        expect(guidance).toContain("useRuntimeConfig(event)");
      }
    });
  });

  it("protects a dangling guide link before creating the other preset files", async () => {
    await withTempDir("ctxwise-preset-link-", async (projectRoot) => {
      const link = join(projectRoot, "CLAUDE.md");
      await symlink(join(projectRoot, "missing"), link, "junction");

      await expect(
        applyPresetToProject({
          projectRoot,
          presetName: "nuxt-vue",
          writeGuidance: true,
          preserveExisting: true,
        }),
      ).rejects.toThrow(/CLAUDE\.md/);
      expect(await readdir(projectRoot)).toEqual(["CLAUDE.md"]);
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
    });
  });

  it("generates Tauri v2 guidance only when requested", async () => {
    await withTempDir("ctxwise-tauri-", async (projectRoot) => {
      const options = { projectRoot, presetName: "tauri-rust" };
      const budgetOnly = await applyPresetToProject(options);
      expect(budgetOnly.guidancePaths).toEqual([]);
      expect(await readdir(projectRoot)).toEqual(["ctxwise.budget.yaml"]);
      expect(parseYaml(await readFile(budgetOnly.budgetPath, "utf8"))).toEqual({
        version: 1,
        maxKnownTokens: 2800,
        maxContributorTokens: 1000,
        unknown: "warn",
      });

      await applyPresetToProject({ ...options, writeGuidance: true });
      const guidance = await readFile(join(projectRoot, "AGENTS.md"), "utf8");
      expect(guidance).toContain("Tauri v2 + Rust + TypeScript");
      expect(guidance).toContain("invoke()");
      expect(guidance).toContain("src-tauri/capabilities/");
      expect(guidance).toContain("cargo clippy");
      expect(await readFile(join(projectRoot, "CLAUDE.md"), "utf8")).toBe(
        guidance,
      );
    });
  });

  it("writes the Android Compose budget and both project guides", async () => {
    await withTempDir("ctxwise-android-", async (root) => {
      await applyPresetToProject({
        presetName: "android-compose",
        projectRoot: root,
        writeGuidance: true,
      });

      const budget = await readFile(join(root, "ctxwise.budget.yaml"), "utf8");
      expect(parseYaml(budget)).toEqual({
        version: 1,
        maxKnownTokens: 2800,
        maxContributorTokens: 1000,
        unknown: "warn",
      });

      for (const file of ["AGENTS.md", "CLAUDE.md"]) {
        const guidance = await readFile(join(root, file), "utf8");
        expect(guidance).toContain("Kotlin + Jetpack Compose + Hilt");
        expect(guidance).toContain("hiltViewModel()");
        expect(guidance).toContain("collectAsStateWithLifecycle()");
      }
    });
  });

  it("applies the Java Spring Boot preset with its budget and guidance", async () => {
    await withTempDir("ctxwise-spring-boot-", async (root) => {
      const applied = await applyPresetToProject({
        presetName: "spring-boot-java",
        projectRoot: root,
        writeGuidance: true,
      });

      expect(applied.preset.stack).toBe("Java 21 + Spring Boot 3 + JPA");
      expect(applied.preset.rules).toHaveLength(5);
      expect(applied.preset.budget).toEqual({
        maxKnownTokens: 3000,
        maxContributorTokens: 1100,
        unknown: "warn",
      });
      expect(await readFile(applied.budgetPath, "utf8")).toContain(
        "maxKnownTokens: 3000",
      );
      expect(applied.guidancePaths).toHaveLength(2);
      for (const guidancePath of applied.guidancePaths) {
        const guidance = await readFile(guidancePath, "utf8");
        expect(guidance).toContain("Java 21 + Spring Boot 3 + JPA");
        for (const rule of applied.preset.rules) {
          expect(guidance).toContain(rule);
        }
      }
    });
  });

  it("applies a preset to a project and optionally generates AGENTS.md and CLAUDE.md", async () => {
    await withTempDir("ctxwise-presets-", async (root) => {
      const applied = await applyPresetToProject({
        presetName: "nextjs-typescript",
        projectRoot: root,
        writeGuidance: true,
      });

      expect(applied.guidancePaths).toHaveLength(2);
      const budgetContent = await readFile(applied.budgetPath, "utf8");
      expect(budgetContent).toContain("maxKnownTokens: 3200");

      const markdown = renderPresetGuidanceMarkdown(applied.preset);
      expect(markdown).toContain("Next.js + TypeScript + Tailwind");
    });
  });

  it("resolves sveltekit-typescript as an alias for the sveltekit preset", async () => {
    await withTempDir("ctxwise-presets-alias-", async (root) => {
      const applied = await applyPresetToProject({
        presetName: "sveltekit-typescript",
        projectRoot: root,
        writeGuidance: true,
      });

      expect(applied.preset.name).toBe("sveltekit");
      expect(applied.guidancePaths).toHaveLength(2);
      const budgetContent = await readFile(applied.budgetPath, "utf8");
      expect(budgetContent).toContain("maxKnownTokens: 3000");
    });
  });

  it("throws a clear error for unknown preset names", async () => {
    await withTempDir("ctxwise-presets-err-", async (root) => {
      await expect(
        applyPresetToProject({
          presetName: "nonexistent-stack",
          projectRoot: root,
        }),
      ).rejects.toThrow(/Unknown preset/);
    });
  });

  describe("PRESET_ALIASES", () => {
    const aliases = Object.entries(PRESET_ALIASES);

    it("has at least one alias", () => {
      expect(aliases.length).toBeGreaterThan(0);
    });

    it.each(aliases)(
      "alias %s points at the built-in preset %s",
      async (alias, target) => {
        const names = (await listBuiltInPresets()).map((p) => p.name);
        expect(
          names,
          `alias "${alias}" -> missing preset "${target}"`,
        ).toContain(target);
        expect(resolvePresetName(alias)).toBe(target);
      },
    );

    it("never shadows a real preset name", async () => {
      const names = new Set((await listBuiltInPresets()).map((p) => p.name));
      const shadowing = Object.keys(PRESET_ALIASES).filter((alias) =>
        names.has(alias),
      );
      expect(shadowing).toEqual([]);
    });

    it("resolves aliases case- and whitespace-insensitively", () => {
      expect(resolvePresetName("  NextJS ")).toBe("nextjs-typescript");
      expect(resolvePresetName("\tTurboRepo\n")).toBe("monorepo-turbo");
      expect(resolvePresetName(" Rust-Cargo ")).toBe("rust-cargo");
    });
  });
});

describe("built-in preset files stay consistent", () => {
  const presetsDir = fileURLToPath(new URL("../../presets/", import.meta.url));

  async function loadPresetFiles() {
    const files = (await readdir(presetsDir))
      .filter((file) => file.endsWith(".yaml"))
      .sort();
    return Promise.all(
      files.map(async (file) => ({
        file,
        preset: parsePresetYaml(await readFile(join(presetsDir, file), "utf8")),
      })),
    );
  }

  it("finds the preset files", async () => {
    expect((await loadPresetFiles()).length).toBeGreaterThan(0);
  });

  it("keeps the README budget template count in sync with the CLI", async () => {
    const readme = await readFile(
      new URL("../../README.md", import.meta.url),
      "utf8",
    );
    const count = readme.match(/\[(\d+) budget templates\]\(presets\)/)?.[1];
    const presets = await listBuiltInPresets();
    expect(count, "Update the preset count in README.md").toBe(
      String(presets.length),
    );
  });

  it("names every file after its preset name", async () => {
    for (const { file, preset } of await loadPresetFiles()) {
      expect(`${preset.name}.yaml`, `${file}: name is "${preset.name}"`).toBe(
        file,
      );
    }
  });

  it("uses each preset name only once", async () => {
    const seen = new Map<string, string>();
    for (const { file, preset } of await loadPresetFiles()) {
      expect(
        seen.get(preset.name),
        `${file}: name "${preset.name}" is already used by ${seen.get(preset.name)}`,
      ).toBeUndefined();
      seen.set(preset.name, file);
    }
  });

  it("keeps maxContributorTokens within maxKnownTokens", async () => {
    for (const { file, preset } of await loadPresetFiles()) {
      const { maxContributorTokens, maxKnownTokens } = preset.budget;
      expect(
        maxContributorTokens,
        `${file}: maxContributorTokens ${maxContributorTokens} > maxKnownTokens ${maxKnownTokens}`,
      ).toBeLessThanOrEqual(maxKnownTokens);
    }
  });

  it("has no blank rules", async () => {
    for (const { file, preset } of await loadPresetFiles()) {
      preset.rules.forEach((rule, index) => {
        expect(rule.trim(), `${file}: rules[${index}] is blank`).not.toBe("");
      });
    }
  });
});
