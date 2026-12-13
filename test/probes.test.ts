import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { npmProbeDefinitions } from "../src/npm-probes.ts";
import { createInventoryProbe, type InventoryProbeOptions, type ProbeDefinition } from "../src/probes.ts";

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "pi-leftovers-probes-test-"));
  t.after(() => rm(temp, { force: true, recursive: true }));
  const trusted = join(temp, "trusted");
  const hostile = join(temp, "hostile");
  await Promise.all([mkdir(trusted), mkdir(hostile)]);
  async function executable(dir: string, name: string, body: string) {
    const path = join(dir, name);
    await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    return path;
  }
  const runner = (definitions: readonly ProbeDefinition[], options: Partial<InventoryProbeOptions> = {}) =>
    createInventoryProbe({ definitions, trustedRoots: [trusted], binDirectories: [trusted], ...options });
  return { trusted, hostile, executable, runner };
}

const request = (id: string, ...parameters: string[]) => ({ id, parameters });
const definition = (program: string, options: Partial<ProbeDefinition> = {}): ProbeDefinition => ({
  id: "fixture", program, offline: true, args: (parameters) => parameters, validateOutput: () => true, ...options,
});
const unknown = (reason: string) => ({ status: "unknown", reason });

test("uses a trusted executable and neutral cwd, with no inherited secrets or shell interpretation", async (t) => {
  const { trusted, hostile, executable, runner } = await fixture(t);
  const marker = join(hostile, "should-not-exist");
  await executable(hostile, "probe", 'printf shadowed > "$PWD/should-not-exist"');
  await writeFile(join(hostile, ".npmrc"), "fixture that must not be loaded\n");
  const path = await executable(trusted, "probe", `
    test ! -e .npmrc || exit 8
    printf '%s\\n' "$PWD" "$HOME" "$PATH" "\${PROBE_PRIVATE-unset}" "\${HTTPS_PROXY-unset}" "\${NPM_CONFIG_PREFIX-unset}" "$1"
  `);
  const priorCwd = process.cwd();
  const keys = ["PATH", "PROBE_PRIVATE", "HTTPS_PROXY", "NPM_CONFIG_PREFIX"];
  const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.chdir(hostile);
  process.env.PATH = hostile;
  process.env.PROBE_PRIVATE = "secret";
  process.env.HTTPS_PROXY = "http://example.invalid";
  process.env.NPM_CONFIG_PREFIX = hostile;
  try {
    const literal = `a; /usr/bin/touch ${marker}`;
    const response = await runner([definition("probe")]).run(request("fixture", literal));
    assert.equal(response.status, "ok");
    if (response.status !== "ok") return;
    const [cwd, home, searchPath, ...rest] = response.stdout.trimEnd().split("\n");
    assert.equal(response.executable, await realpath(path));
    assert.equal(searchPath, await realpath(trusted));
    assert.notEqual(cwd, hostile);
    assert.equal(await realpath(join(cwd, "..")), await realpath(tmpdir()));
    assert.ok(home.includes("pi-leftovers-probe-"));
    assert.deepEqual(rest, ["unset", "unset", "unset", literal]);
    await assert.rejects(access(home), { code: "ENOENT" });
    await assert.rejects(access(marker), { code: "ENOENT" });
  } finally {
    process.chdir(priorCwd);
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
});

test("extraEnv is passed through, but cannot override PATH, HOME, or inherited secrets", async (t) => {
  const { trusted, executable, runner } = await fixture(t);
  await executable(trusted, "probe", `printf '%s\\n' "$HOMEBREW_NO_AUTO_UPDATE" "$DOCKER_HOST" "$PATH" "\${PROBE_PRIVATE-unset}"`);
  const response = await runner([definition("probe")], {
    extraEnv: { HOMEBREW_NO_AUTO_UPDATE: "1", DOCKER_HOST: "unix:///var/run/docker.sock", PATH: "/tmp" },
  }).run(request("fixture"));
  assert.equal(response.status, "ok");
  if (response.status !== "ok") return;
  const [flag, dockerHost, searchPath, secret] = response.stdout.trimEnd().split("\n");
  assert.equal(flag, "1");
  assert.equal(dockerHost, "unix:///var/run/docker.sock");
  assert.equal(searchPath, await realpath(trusted));
  assert.equal(secret, "unset");
});

test("npm probes use fixed offline arguments and reject unknown scopes, remote contexts, and invalid names", async (t) => {
  const { trusted, hostile, executable, runner } = await fixture(t);
  const marker = join(hostile, "ran");
  await executable(trusted, "node", "exit 98"); // a trusted PATH helper, not needed by the fake shell script
  await executable(trusted, "npm", `
    test "$CI" = true && test "$NO_UPDATE_NOTIFIER" = 1 || exit 2
    printf 'invoked' > '${marker}'
    printf '{}\\n'
  `);
  const prefix = join(trusted, "scope with space");
  const definitions = npmProbeDefinitions([prefix, "//remote/share", "/any/../untrusted"]);
  const targeted = definitions.find(({ id }) => id === "npm.package")!;
  assert.deepEqual(targeted.args(["@scope/item", prefix]), [
    "--global", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
    "--logs-max=0", "--loglevel=silent", "--userconfig=/dev/null", "--globalconfig=./.pi-leftovers-global-npmrc",
    `--prefix=${prefix}`, "ls", "--depth=0", "--json", "--", "@scope/item",
  ]);
  const probe = runner(definitions);
  for (const invalid of [
    request("npm.package", "--help"), request("npm.package", "a;echo"), request("npm.package", "$(id)"),
    request("npm.package", "@scope/item@1.0"), request("npm.package", "https://example.invalid/x"),
    request("npm.package", "a\n"), request("npm.list", "//remote/share"), request("npm.list", "/any/../untrusted"),
    request("npm.root", "/unapproved"), request("npm.uninstall", "x"),
    { ...request("npm.list"), context: "remote" as const }, { ...request("npm.list"), context: "unknown" as const },
  ]) assert.deepEqual(await probe.run(invalid), unknown("unsafe"), JSON.stringify(invalid));
  await assert.rejects(access(marker), { code: "ENOENT" });
  assert.equal((await probe.run(request("npm.package", "@scope/item", prefix))).status, "ok");
  await access(marker);
});

test("does not follow executable or interpreter links out of trusted roots", async (t) => {
  const { trusted, hostile, executable, runner } = await fixture(t);
  const outside = await executable(hostile, "outside", "exit 0");
  await symlink(outside, join(trusted, "outside"));
  const target = await executable(trusted, "inside", "printf trusted");
  await symlink(target, join(trusted, "inside-link"));
  assert.deepEqual(await runner([definition("outside")]).run(request("fixture")), unknown("unsafe"));
  assert.deepEqual(await runner([definition("inside", { helpers: ["outside"] })]).run(request("fixture")), unknown("unsafe"));
  const result = await runner([definition("inside-link")]).run(request("fixture"));
  assert.equal(result.status, "ok");
  assert.equal(result.executable, await realpath(target));
  assert.equal(result.stdout, "trusted");
  assert.match(result.executableStamp ?? "", /^[a-f0-9]{64}$/);
  assert.deepEqual(await runner([definition("inside")], { binDirectories: [hostile] }).run(request("fixture")), unknown("unsafe"));
});

test("returns sanitized unknown reasons for failed, missing, denied, invalid, and offline-unverified probes", async (t) => {
  const { trusted, executable, runner } = await fixture(t);
  const denied = await executable(trusted, "denied", "exit 0");
  await chmod(denied, 0o600);
  await executable(trusted, "failure", "printf 'private diagnostic' >&2; exit 1");
  await executable(trusted, "malformed", "printf 'invalid output with private data'");
  for (const [spec, reason] of [
    [definition("missing"), "unavailable"], [definition("denied"), "denied"], [definition("failure"), "failed"],
    [definition("malformed", { validateOutput: (text) => JSON.parse(text) }), "bad-output"],
    [definition("failure", { offline: false }), "unsafe"], [definition("./failure"), "unsafe"],
  ] as const) assert.deepEqual(await runner([spec]).run(request("fixture")), unknown(reason));
});

test("caps combined output and bounds hung subprocesses and cancellation", async (t) => {
  const { trusted, executable, runner } = await fixture(t);
  await executable(trusted, "noisy", "printf 12345678; printf abcdefgh >&2");
  await executable(trusted, "hung", "/bin/sleep 3 & wait");
  // Keep the output-limit assertion independent of the deliberately short deadline.
  const capped = runner([definition("noisy")], { maxOutputBytes: 12 });
  assert.deepEqual(await capped.run(request("fixture")), unknown("output-limit"));
  const probe = runner([definition("hung", { id: "hung" })], { timeoutMs: 400 });
  assert.deepEqual(await probe.run(request("hung")), unknown("timeout"));
  assert.deepEqual(await probe.run(request("hung"), AbortSignal.timeout(100)), unknown("cancelled"));
  assert.deepEqual(await probe.run(request("hung"), AbortSignal.abort()), unknown("cancelled"));
});
