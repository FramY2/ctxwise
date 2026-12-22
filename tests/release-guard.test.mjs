import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { published } from "../scripts/release-guard.mjs";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const { name, version } = pkg;
const tag = "v" + version;
const env = {
  GITHUB_REF_TYPE: "tag",
  GITHUB_REF_NAME: tag,
  GITHUB_REF: "refs/tags/" + tag,
};
const metadata = {
  name,
  "dist-tags": { latest: "0.0.0-test" },
  versions: { "0.0.0-test": { name, version: "0.0.0-test" } },
};
const mock =
  (body, status = 200) =>
  async (url, options) => {
    assert.equal(
      url,
      "https://registry.npmjs.org/" + name.replaceAll("/", "%2F"),
    );
    assert.equal(options.redirect, "error");
    return { status, json: async () => body };
  };

test("a branch, a mismatched tag and invalid packages stop before the registry", async () => {
  let calls = 0;
  const unexpected = () => {
    calls++;
    throw new Error("unexpected request");
  };
  for (const change of [
    { GITHUB_REF_TYPE: "branch" },
    { GITHUB_REF_NAME: tag + "-other" },
    { GITHUB_REF: "refs/heads/" + tag },
    { GITHUB_REF: "" },
  ]) {
    await assert.rejects(
      published(pkg, { ...env, ...change }, unexpected),
      /exact release tag/,
    );
  }
  for (const change of [
    { name: "@other/package" },
    { version: "1.02.3" },
    { version: "1.2.3-00" },
    { private: true },
    {
      publishConfig: {
        ...pkg.publishConfig,
        registry: "https://invalid.example",
      },
    },
  ]) {
    await assert.rejects(
      published({ ...pkg, ...change }, env, unexpected),
      /package identity/,
    );
  }
  assert.equal(calls, 0);
});

test("only confirmed absence permits a publish attempt", async () => {
  assert.equal(await published(pkg, env, mock(metadata)), false);
  assert.equal(
    await published(
      pkg,
      env,
      mock({
        name,
        "dist-tags": { latest: version },
        versions: Object.fromEntries([[version, { name, version }]]),
      }),
    ),
    true,
  );
  for (const status of [301, 401, 403, 404, 429, 500, 503]) {
    await assert.rejects(published(pkg, env, mock(metadata, status)), /HTTP/);
  }
  for (const body of [
    null,
    {},
    { name, versions: {} },
    { name, versions: [] },
    { ...metadata, name: "unrelated" },
    { ...metadata, error: "failed" },
    { ...metadata, "dist-tags": { latest: version } },
    { ...metadata, "dist-tags": {} },
    { ...metadata, "dist-tags": [] },
    { name, versions: metadata.versions },
    { ...metadata, error: "" },
    {
      name,
      "dist-tags": { latest: version },
      versions: Object.fromEntries([[version, { name, version: "other" }]]),
    },
  ]) {
    await assert.rejects(published(pkg, env, mock(body)), /metadata/);
  }
  await assert.rejects(
    published(pkg, env, async () => {
      throw new Error("offline");
    }),
    /offline/,
  );
  await assert.rejects(
    published(pkg, env, async () => ({
      status: 200,
      json: async () => JSON.parse("{"),
    })),
    SyntaxError,
  );
});
