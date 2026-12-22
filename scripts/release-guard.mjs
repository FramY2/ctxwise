import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const name = "@framy2/ctxwise";
const registry = "https://registry.npmjs.org";
const number = "(?:0|[1-9][0-9]*)";
const part = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const semver = new RegExp(
  "^" +
    [number, number, number].join("\\.") +
    "(?:-" +
    part +
    "(?:\\." +
    part +
    ")*)?$",
);

export function checkTag(pkg, env) {
  const { version, publishConfig } = pkg;
  if (
    pkg.name !== name ||
    typeof version !== "string" ||
    !semver.test(version) ||
    pkg.private ||
    publishConfig?.access !== "public" ||
    publishConfig.provenance !== true ||
    (publishConfig.registry ?? registry).replace(/\/$/, "") !== registry
  ) {
    throw new Error(
      "Check the package identity, version and public npm configuration.",
    );
  }
  const tag = "v" + version;
  if (
    env.GITHUB_REF_TYPE !== "tag" ||
    env.GITHUB_REF_NAME !== tag ||
    env.GITHUB_REF !== "refs/tags/" + tag
  ) {
    throw new Error(
      "Select the exact release tag " + tag + " for this package.",
    );
  }
}

// Only an existing package with a readable versions table can establish absence.
// A failed request (including a package-level 404) never permits publication.
export async function published(pkg, env, request) {
  checkTag(pkg, env);
  const response = await request(registry + "/" + name.replace("/", "%2F"), {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  if (response.status !== 200) {
    throw new Error("Cannot verify npm versions. HTTP " + response.status);
  }
  const data = await response.json();
  const versions = data?.versions;
  const tags = data?.["dist-tags"];
  if (
    data?.name !== name ||
    Object.hasOwn(data, "error") ||
    !versions ||
    typeof versions !== "object" ||
    Array.isArray(versions) ||
    !Object.keys(versions).length ||
    !tags ||
    typeof tags !== "object" ||
    Array.isArray(tags) ||
    !Object.keys(tags).length ||
    !Object.values(tags).every(
      (tag) => typeof tag === "string" && Object.hasOwn(versions, tag),
    ) ||
    !Object.entries(versions).every(
      ([key, item]) =>
        semver.test(key) && item?.name === name && item?.version === key,
    )
  ) {
    throw new Error("Incomplete npm package metadata. Publication blocked.");
  }
  return Object.hasOwn(versions, pkg.version);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (process.argv[2] === "tag") {
    checkTag(pkg, process.env);
  } else if (process.argv[2] === "registry" && process.env.GITHUB_OUTPUT) {
    const found = await published(pkg, process.env, fetch);
    appendFileSync(process.env.GITHUB_OUTPUT, "published=" + found + "\n");
  } else {
    throw new Error("Expected tag or registry (with GITHUB_OUTPUT).");
  }
}
