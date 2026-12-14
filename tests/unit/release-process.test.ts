import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { satisfies } from "semver";
import { parse } from "yaml";
import { ENGINE_VERSION } from "../../src/core/version.ts";

type PackageManifest = {
  version: string;
  files: string[];
  bin: Record<string, string>;
  exports: Record<string, string>;
  engines: Record<string, string>;
  scripts: Record<string, string>;
  peerDependencies: Record<string, string>;
};

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tagScript = fileURLToPath(new URL("../../scripts/check-release-tag.mjs", import.meta.url));
const publishWorkflow = fileURLToPath(new URL("../../.github/workflows/publish.yml", import.meta.url));
const ciWorkflow = fileURLToPath(new URL("../../.github/workflows/ci.yml", import.meta.url));
const packageJson = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"),
) as PackageManifest;

function runTag(tag: string, version: string) {
  const dir = mkdtempSync(join(tmpdir(), "ci-diet-release-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dsh-ci-diet", version }));
    const result = spawnSync(process.execPath, [tagScript, tag], { cwd: dir, encoding: "utf8" });
    return { code: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A throwaway repository copy with the contract areas and the sync script, so
// the script's own fallback path can be exercised without the design pack.
function contractsWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), "ci-diet-contracts-"));
  for (const area of ["contracts", "examples"]) {
    cpSync(join(repoRoot, area), join(dir, area), { recursive: true });
  }
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(join(repoRoot, "scripts", "sync-contracts.mjs"), join(dir, "scripts", "sync-contracts.mjs"));
  return dir;
}

function runSync(dir: string, args: string[]) {
  const env = { ...process.env };
  delete env.CI_DIET_DESIGN_PACK;
  const result = spawnSync(process.execPath, ["scripts/sync-contracts.mjs", ...args], {
    cwd: dir,
    encoding: "utf8",
    env,
  });
  return { code: result.status, stdout: String(result.stdout), stderr: String(result.stderr) };
}

test("package version matches the engine version", () => {
  assert.equal(ENGINE_VERSION, packageJson.version);
});

test("the published package builds its artifacts before packing", () => {
  // dist/ is gitignored, so a fresh clone has no artifacts to ship. The prepack
  // hook is what turns a clean checkout into a package with a working bin.
  assert.equal(packageJson.scripts.prepack, "npm run build");
  assert.match(packageJson.scripts.build ?? "", /tsc -p tsconfig\.build\.json/);
  assert.ok(packageJson.files.includes("contracts/output-v1.schema.json"));
  assert.ok(packageJson.files.includes("contracts/ci-diet.schema.json"));
  assert.equal(packageJson.exports["./contracts/output-v1.schema.json"], "./contracts/output-v1.schema.json");
  assert.ok(packageJson.files.includes("dist"), "files must ship dist/");
  assert.equal(packageJson.bin["ci-diet"], "./dist/cli/index.js");
  assert.equal(packageJson.exports["."], "./dist/dsh/bootstrap.js");
});

test("test:core refuses to report an empty run as passing", () => {
  assert.equal(packageJson.scripts["test:core"], "node scripts/test-core.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ci-diet-tests-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    cpSync(join(repoRoot, "scripts", "test-core.mjs"), join(dir, "scripts", "test-core.mjs"));
    mkdirSync(join(dir, "tests", "unit"), { recursive: true });
    const empty = spawnSync(process.execPath, ["scripts/test-core.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(empty.status, 1);
    assert.match(String(empty.stderr), /refusing to report a passing run/);

    writeFileSync(
      join(dir, "tests", "unit", "sample.test.ts"),
      'import { test } from "node:test";\ntest("sample", () => {});\n',
    );
    const filled = spawnSync(process.execPath, ["scripts/test-core.mjs"], { cwd: dir, encoding: "utf8" });
    assert.equal(filled.status, 0, String(filled.stderr));
    assert.match(String(filled.stdout), /running 1 test files/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DSH engines and tools share a minimum and admit future host prereleases", () => {
  const range = packageJson.peerDependencies["@deepseek-ai/dsh-tools"] ?? "";
  assert.equal(packageJson.engines.dsh, range);
  assert.equal(range, ">=0.2.1-rc.2");
  const hosts: string[] = parse(readFileSync(ciWorkflow, "utf8")).jobs.browser.strategy.matrix.dsh;
  assert.deepEqual(hosts, ["0.2.1-rc.2", "0.2.2-rc.1", "0.2.2-rc.5", "0.3.0-alpha.1", "latest"]);
  const options = { includePrerelease: true };
  for (const version of [...hosts.filter(host => host !== "latest"), "0.3.0-rc.2", "0.4.0-alpha.1", "1.0.0"]) {
    assert.ok(satisfies(version, range, options), version);
  }
  assert.equal(satisfies("0.2.1-rc.1", range, options), false);
});

test("CI runs the suite on the declared Node floor", () => {
  const doc = parse(readFileSync(ciWorkflow, "utf8")) as Record<string, unknown>;
  const job = (doc.jobs as Record<string, unknown>).check as Record<string, unknown>;
  const steps = job.steps as Array<Record<string, unknown>>;
  const node = steps.findIndex((step) => String(step.uses ?? "").startsWith("actions/setup-node@"));
  assert.notEqual(node, -1, "ci.yml must provision Node explicitly");
  const setup = steps[node] ?? {};
  const withBlock = (setup.with ?? {}) as Record<string, string>;
  const pinned = withBlock["node-version"] ?? "";
  assert.notEqual(pinned, "", "setup-node must pin a node-version");
  assert.match(packageJson.engines.node ?? "", new RegExp(pinned.replace(/\./g, "\\.")));
  const unit = steps.findIndex((step) => String(step.run ?? "").includes("test:core"));
  assert.ok(node < unit, "setup-node must precede the test run");
});

test("contract lock verifies the copies when the design pack is absent", () => {
  const dir = contractsWorkspace();
  try {
    const result = runSync(dir, ["--check"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /contracts match contracts\.lock\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tampered contract is rejected by the lock", () => {
  const dir = contractsWorkspace();
  try {
    const file = join(dir, "contracts", "coverage-policy.json");
    writeFileSync(file, readFileSync(file, "utf8") + "\n");
    const result = runSync(dir, ["--check"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /changed since contracts\.lock\.json was written/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock that names another design pack is rejected", () => {
  const dir = contractsWorkspace();
  try {
    const file = join(dir, "contracts", "contracts.lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    lock.pack = "ci-diet-design-v9.9.9";
    writeFileSync(file, JSON.stringify(lock, null, 2) + "\n");
    const result = runSync(dir, ["--check"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /pack "ci-diet-design-v9\.9\.9" is not "ci-diet-design-v0\.2\.1"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tampered provenance anchor is rejected", () => {
  const dir = contractsWorkspace();
  try {
    const file = join(dir, "contracts", "UPSTREAM.md");
    const text = readFileSync(file, "utf8").replace(
      /Archive sha256 \| `[0-9a-f]{64}`/,
      "Archive sha256 | `" + "a".repeat(64) + "`",
    );
    writeFileSync(file, text);
    const result = runSync(dir, ["--check"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /archive sha256/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("update-lock refuses to certify the working tree without the design pack", () => {
  const dir = contractsWorkspace();
  try {
    const file = join(dir, "contracts", "contracts.lock.json");
    const before = readFileSync(file, "utf8");
    const result = runSync(dir, ["--update-lock"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /refusing to update contracts\/contracts\.lock\.json/);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release tag accepts a matching vX.Y.Z tag", () => {
  const result = runTag("v0.1.0", "0.1.0");
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /tag v0\.1\.0 matches package\.json version 0\.1\.0/);
});

test("release tag accepts a matching prerelease tag", () => {
  const result = runTag("v1.2.3-rc.1", "1.2.3-rc.1");
  assert.equal(result.code, 0, result.stderr);
});

test("release tag rejects a tag from another version", () => {
  const result = runTag("v0.1.1", "0.1.0");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /tag "v0\.1\.1" does not match package\.json version "0\.1\.0"/);
});

test("release tag rejects a tag without the v prefix", () => {
  const result = runTag("0.1.0", "0.1.0");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /does not match/);
});

test("release tag rejects a non-semver package version", () => {
  const result = runTag("v0.1", "0.1");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /is not semver/);
});

test("publish workflow publishes on v* tags with OIDC and no token", () => {
  const text = readFileSync(publishWorkflow, "utf8");
  const doc = parse(text) as Record<string, unknown>;
  const triggers = doc.on as Record<string, unknown>;
  const push = triggers.push as Record<string, unknown>;
  assert.deepEqual(push.tags, ["v*"]);

  const permissions = doc.permissions as Record<string, string>;
  assert.equal(permissions.contents, "read");
  assert.equal(permissions["id-token"], "write");

  assert.doesNotMatch(text, /NODE_AUTH_TOKEN\s*:/);
  assert.doesNotMatch(text, /registry-url\s*:/);
  assert.doesNotMatch(text, /secrets\.[A-Z0-9_]*TOKEN/);

  const job = (doc.jobs as Record<string, unknown>).publish as Record<string, unknown>;
  const steps = job.steps as Array<Record<string, unknown>>;
  const runs = steps.map((step) => String(step.run ?? "")).join("\n");
  assert.match(runs, /npm install --global npm@\^11\.15\.0/);
  assert.match(runs, /scripts\/check-release-tag\.mjs/);
  assert.match(runs, /npm publish --provenance --access public/);
  assert.match(runs, /npm publish --provenance --access public --ignore-scripts/);
  const buildIndex = steps.findIndex((step) => step.run === "bun run build");
  const smokeIndex = steps.findIndex((step) => step.run === "bun run smoke:node");
  const publishIndex = steps.findIndex((step) => String(step.run).startsWith("npm publish"));
  assert.ok(buildIndex >= 0 && buildIndex < smokeIndex && smokeIndex < publishIndex, "publishing without prepack requires a prior build and smoke test");
  assert.match(runs, /npm view "dsh-ci-diet@\$version" version/);
  const tarballTest = steps.findIndex((step) => String(step.run).includes("npm run smoke:package -- --tarball"));
  assert.ok(tarballTest > smokeIndex && tarballTest < publishIndex);
  assert.match(String(steps[publishIndex]?.run), /--ignore-scripts "\$TESTED_TARBALL"/);
  assert.deepEqual(steps[publishIndex]?.env, { TESTED_TARBALL: "${{ steps.package.outputs.tarball }}" });
  assert.equal(job.needs, "compatibility");
  assert.equal(parse(text).jobs.compatibility.uses, "./.github/workflows/ci.yml");
  const ci = parse(readFileSync(ciWorkflow, "utf8"));
  assert.ok(Object.hasOwn(ci.on, "workflow_call"));
  assert.deepEqual(ci.jobs["npm-compatibility"].strategy.matrix.npm, ["10.9.4", "11.15.0", "12.2.3"]);
  const upload = steps.findIndex(step => (step.with as { name?: string } | undefined)?.name === "tested-tarball");
  assert.ok(upload > tarballTest && upload < publishIndex);
  assert.equal((steps[upload]?.with as { path: string } | undefined)?.path, "${{ steps.package.outputs.tarball }}");
  const verify = parse(text).jobs["verify-publication"];
  assert.equal(verify.needs, "publish");
  assert.deepEqual(verify.permissions, { contents: "read" });
  assert.match(verify.steps.at(-3).uses, /^actions\/download-artifact@/);
  assert.deepEqual(verify.steps.at(-3).with, { name: "tested-tarball", path: "${{ runner.temp }}/tested" });
  assert.equal(verify.steps.at(-2).run, 'node scripts/verify-published.mjs "$RUNNER_TEMP/tested/dsh-ci-diet-${RELEASE_TAG#v}.tgz"');
  assert.doesNotMatch(JSON.stringify(verify), /npm publish/);
  assert.equal(ci.jobs.package.with.os, "${{ matrix.os }}");
  const matrix = parse(readFileSync(ciWorkflow, "utf8")).jobs.package;
  assert.deepEqual(matrix.strategy.matrix.os, ["ubuntu-latest", "windows-latest"]);
  assert.equal(matrix.uses, "./.github/workflows/package-smoke.yml");
});

test("post-publish verification checks metadata and downloaded bytes against the tested archive", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { publishedBytes } from "./scripts/verify-published.mjs";
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";
    const tested = Buffer.from("fixture");
    const integrity = "sha512-" + createHash("sha512").update(tested).digest("base64");
    const tarball = "https://registry.npmjs.org/example/-/example-1.0.0.tgz";
    const verify = (version, hash, archive) => publishedBytes("example", "1.0.0", tested,
      async url => String(url) === tarball ? new Response(archive) :
        Response.json({ name: "example", version, dist: { integrity: hash, tarball } }));
    assert.deepEqual(await verify("1.0.0", integrity, tested), tested);
    await assert.rejects(verify("1.0.1", integrity, tested), /identity mismatch/);
    await assert.rejects(verify("1.0.0", "wrong", tested), /integrity mismatch/);
    await assert.rejects(verify("1.0.0", integrity, "changed"), /differs/);
  `], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("scheduled digest collects only with explicit network access and a read-only token", () => {
  const doc = parse(readFileSync(join(repoRoot, "docs/guide/ci-diet-digest.yml"), "utf8"));
  assert.equal(doc.on.schedule.length, 2);
  assert.ok(Object.values(doc.permissions).every(value => value === "read"));
  assert.match(doc.jobs.digest.steps.at(-1).run, /digest --checkout . --network/);
});

test("post-publish verification waits for registry propagation without retrying permanent failures", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { waitForPublication } from "./scripts/verify-published.mjs";
    import assert from "node:assert/strict";
    import { createHash } from "node:crypto";

    const tested = Buffer.from("release");
    const tarball = "https://registry.npmjs.org/example/-/example-1.0.0.tgz";
    const integrity = "sha512-" + createHash("sha512").update(tested).digest("base64");
    const metadata = { name: "example", version: "1.0.0", dist: { integrity, tarball } };
    function fixture(request) {
      let elapsed = 0;
      const waits = [], logs = [];
      const run = () => waitForPublication("example", "1.0.0", tested, {
        request: (url, options) => request(url, options, elapsed), now: () => elapsed, log: message => logs.push(message),
        sleep: async ms => { waits.push(ms); elapsed += ms; },
      });
      return { run, waits, logs };
    }

    let calls = 0, downloads = 0;
    const delayed = fixture(async (url, options) => {
      assert.equal(options.cache, "no-store");
      assert.ok(options.signal instanceof AbortSignal);
      if (String(url) === tarball) return ++downloads === 1 ? new Response(null, {status: 404}) : new Response(tested);
      calls++;
      if (calls <= 6) return new Response(null, {status: 404});
      if (calls === 7) return new Response(null, {status: 429, headers: {"Retry-After": "35"}});
      if (calls === 8) return new Response(null, {status: 503});
      if (calls === 9) throw new DOMException("timeout", "TimeoutError");
      if (calls === 10) throw new TypeError("fetch failed", {cause: {code: "ECONNRESET"}});
      return Response.json(metadata);
    });
    assert.deepEqual(await delayed.run(), tested);
    assert.deepEqual(delayed.waits, [5000,10000,20000,30000,30000,30000,35000,30000,30000,30000,30000]);
    assert.equal(delayed.logs.length, delayed.waits.length);
    assert.equal(downloads, 2);

    const cached = fixture(async (url, options, elapsed) => {
      const archive = String(url) === tarball;
      const expires = archive ? 471000 : 300000;
      if (elapsed < expires) {
        const age = archive ? 129 : 0;
        return new Response(null, {status: 404, headers: {"Cache-Control": "public, max-age=300", Age: String(age)}});
      }
      return archive ? new Response(tested) : Response.json(metadata);
    });
    assert.deepEqual(await cached.run(), tested);
    assert.deepEqual(cached.waits, [300000, 171000]);

    const unavailable = fixture(async () => new Response(null, {status: 404}));
    await assert.rejects(unavailable.run(), error => {
      assert.match(error.message, /within 15 minutes/);
      assert.match(error.cause.message, /metadata HTTP 404/);
      return true;
    });
    assert.equal(unavailable.waits.reduce((sum, ms) => sum + ms, 0), 875000);

    for (const [request, expected] of [
      [async () => new Response(null, {status: 403}), /metadata HTTP 403/],
      [async () => Response.json({...metadata, version: "other"}), /identity mismatch/],
      [async () => Response.json({...metadata, dist: {integrity: "other", tarball}}), /integrity mismatch/],
      [async () => Response.json({...metadata, dist: {integrity, tarball: "https://example.org/archive"}}), /Unexpected tarball/],
      [async url => String(url) === tarball ? new Response("changed") : Response.json(metadata), /differs/],
    ]) {
      const permanent = fixture(request);
      await assert.rejects(permanent.run(), expected);
      assert.deepEqual(permanent.waits, []);
    }
  `], { cwd: repoRoot, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("GitHub Release follows verified publication and preserves existing releases", () => {
  const job = parse(readFileSync(publishWorkflow, "utf8")).jobs["github-release"];
  assert.equal(job.needs, "verify-publication");
  assert.deepEqual(job.permissions, { contents: "write" });
  const [step] = job.steps;
  assert.deepEqual(step.env, {
    GH_TOKEN: "${{ github.token }}",
    GH_REPO: "${{ github.repository }}",
    RELEASE_TAG: "${{ github.ref_name }}",
  });

  function run(tag: string, existing = "missing") {
    const stub = `
      gh() {
        case "$1 $2" in
          "release view")
            [[ "$3" == "$RELEASE_TAG" && "$EXISTING" != missing ]] || return 1
            echo "$EXISTING" ;;
          "release create") echo "$@" ;;
          *) exit 2 ;;
        esac
      }
    `;
    return spawnSync("bash", ["-eo", "pipefail", "-c", stub + step.run], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, RELEASE_TAG: tag, EXISTING: existing,
        GH_REPO: "owner/repo", GITHUB_SERVER_URL: "https://github.com" },
    });
  }

  const stable = run("v1.2.3");
  assert.equal(stable.status, 0, stable.stderr);
  assert.match(stable.stdout, /release create v1\.2\.3 --verify-tag --title CI Diet 1\.2\.3 /);
  assert.ok(stable.stdout.includes("owner/repo/blob/v1.2.3/CHANGELOG.md"));
  assert.match(stable.stdout, /--generate-notes --latest/);
  const preview = run("v1.2.3-rc.1");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /--prerelease/);
  assert.doesNotMatch(preview.stdout, /--latest/);
  const published = run("v1.2.3", "false");
  assert.equal(published.status, 0, published.stderr);
  assert.doesNotMatch(published.stdout, /release create/);
  const draft = run("v1.2.3", "true");
  assert.equal(draft.status, 1);
  assert.doesNotMatch(draft.stdout, /release create/);
});
