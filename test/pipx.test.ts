import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import {
  createPipxAdapter, defaultPipxHome, detectPipx, parsePipxList, pipxUninstallArgs, type PipxHome,
} from "../src/managers/pipx.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const fixtureUrl = new URL("./fixtures/pipx/1.11.1/list.json", import.meta.url);
const fixtureExecutable = "/fixture/pipx/bin/pipx";
const executableStamp = "e".repeat(64);
const venvs = ["cowsay", "pycowsay", "pycowsay@2"];

type Doc = { pipx_spec_version: string; venvs: Record<string, { metadata: Record<string, any> }> };
const load = async (): Promise<Doc> => JSON.parse(await readFile(fixtureUrl, "utf8"));

function homeAt(path: string, custom = false): PipxHome {
  return { home: path, custom, binDir: join(path, "..", "bin"), manDir: join(path, "..", "man") };
}
function disposableHome(names: readonly string[] = venvs): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "pi-leftovers-pipx-")));
  for (const name of names) mkdirSync(join(path, "venvs", name), { recursive: true });
  return path;
}

function replies(doc: unknown, executable = fixtureExecutable): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return { calls, async run(request) {
    calls.push(request);
    return request.id === "pipx.list" && request.parameters.length === 1
      ? { status: "ok", executable, executableStamp, stdout: JSON.stringify(doc) } : { status: "unknown", reason: "unsafe" };
  } };
}

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c",
    timestamp: Date.now() - 60_000, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectPipx).map((item) => scope
    ? { ...item, identity: { manager: "pipx", scope, normalizedName: item.normalizedName } } : item);
}

const conformanceHome = disposableHome();
after(() => rmSync(conformanceHome, { recursive: true, force: true }));

adapterConformance({
  adapter: createPipxAdapter({ home: () => homeAt(conformanceHome) }),
  installed: ["pycowsay", "pycowsay@2"],
  matching: [
    "pipx install pycowsay", "pipx install --suffix @2 pycowsay", "pipx install pycowsay==0.0.0.2",
    "pipx install --python python3.9 --pip-args '--no-cache-dir' pycowsay", "pipx inject cowsay pycowsay",
  ],
  rejected: [
    "pipx uninstall pycowsay", "pipx run pycowsay", "pipx install ./local", "pipx install /tmp/pkg.whl", "pipx install git+https://example.invalid/r",
    "pipx install https://example.invalid/pkg.tar.gz", "pipx install $(id)", "pipx install --unknown-flag pycowsay", "pipx install 'pycowsay>=1'",
    "pipx install 'pycowsay[extra]'", "pipx install --python /usr/bin/python3 pycowsay", "pipx install --suffix $S pycowsay", "pipx install --pip-args '--index-url=https://example.invalid' pycowsay",
    "pipx install --suffix @X pycowsay", "pipx install --pip-args '$(id)' pycowsay", "echo pipx install pycowsay", "pipx install",
    "pipx inject cowsay", "pipx inject --suffix @2 cowsay pycowsay",
  ],
  async fixture() {
    const doc = await load();
    return { respond: (request): ProbeResult => request.id === "pipx.list"
      ? { status: "ok", executable: fixtureExecutable, executableStamp, stdout: JSON.stringify(doc) } : { status: "unknown", reason: "unsafe" } };
  },
});

test("detects literal installs and marks force, global, injection, custom locations and uncertainty manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, requestedVersion, manualOnly }) =>
    [normalizedName, requestedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows("pipx install Py_Cowsay==0.0.0.2"), [["py-cowsay", "Py_Cowsay", "0.0.0.2", false]]);
  assert.deepEqual(rows("pipx install --suffix=@2 pycowsay"), [["pycowsay@2", "pycowsay", undefined, false]]);
  assert.deepEqual(rows("pipx install -q --python=3.12 --pip-args='--pre' one two"), [
    ["one", "one", undefined, false], ["two", "two", undefined, false]]);
  for (const command of [
    "pipx install --force pycowsay", "pipx install -f pycowsay", "pipx install --global pycowsay", "sudo pipx install pycowsay",
    "PIPX_HOME=/fixture/home pipx install pycowsay", "PIPX_BIN_DIR=/fixture/bin pipx install pycowsay", "HOME=/fixture/h pipx install pycowsay",
    "pipx install --pip-args '--no-index --find-links=wheels' pycowsay", "pipx inject cowsay pycowsay", "pipx install pycowsay; echo done",
  ]) assert.deepEqual(rows(command).map((row) => row[3]), [true], command);
  assert.deepEqual(rows("pipx inject cowsay pycowsay==1.0"), [["pycowsay", "pycowsay", "1.0", true]]);
});

test("inspects plain, suffixed and injected environments with directory timestamps and pinned executable", async (t) => {
  const home = disposableHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = createPipxAdapter({ home: () => homeAt(home) });
  const probe = replies(await load());
  const result = await adapter.inspectCurrent(["pycowsay", "pycowsay@2", "cowsay", "absent-tool"], probe);
  assert.ok(result.status === "ok" && result.scope === home);
  if (result.status !== "ok") return;
  assert.equal(probe.calls.length, 1);
  assert.deepEqual(probe.calls[0], { id: "pipx.list", parameters: [home] });
  const [plain, suffixed, injected, absent] = result.inspections;
  assert.ok(plain.status === "installed" && suffixed.status === "installed" && injected.status === "installed");
  if (plain.status !== "installed" || suffixed.status !== "installed" || injected.status !== "installed") return;
  assert.equal(plain.fingerprint.version, "0.0.0.2");
  assert.equal(plain.fingerprint.immutableId, "pycowsay|pycowsay|-|index|plain|default");
  assert.equal(suffixed.fingerprint.immutableId, "pycowsay@2|pycowsay|@2|index|plain|default");
  assert.equal(injected.fingerprint.immutableId, "cowsay|cowsay|-|index|injected|default");
  assert.equal(plain.fingerprint.location, join(home, "venvs", "pycowsay"));
  assert.ok(typeof plain.installedAt === "number" && plain.installedAt > 0);
  assert.equal(absent.status, "absent");
});

test("plans uninstall of the exact venv only for verified default, plain, index-sourced environments", async (t) => {
  const home = disposableHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = createPipxAdapter({ home: () => homeAt(home) });
  const result = await adapter.inspectCurrent(["pycowsay", "pycowsay@2", "cowsay"], replies(await load()));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [plain, suffixed, injected] = result.inspections as Extract<Inspection, { status: "installed" }>[];
  const plan = (command: string, inspection: typeof plain) => planRemoval(adapter, evidence(command, result.scope)[0], inspection);
  assert.deepEqual(plan("pipx install pycowsay", plain), { kind: "argv", executable: fixtureExecutable, args: pipxUninstallArgs("pycowsay") });
  assert.deepEqual(plan("pipx install pycowsay==0.0.0.2", plain), { kind: "argv", executable: fixtureExecutable, args: ["uninstall", "pycowsay"] });
  assert.deepEqual(plan("pipx install --suffix @2 pycowsay", suffixed), { kind: "argv", executable: fixtureExecutable, args: ["uninstall", "pycowsay@2"] });
  // a different suffix, version or an injected host environment never plans argv
  assert.equal(plan("pipx install --suffix @2 pycowsay", plain).kind, "manual");
  assert.equal(plan("pipx install pycowsay", suffixed).kind, "manual");
  assert.equal(plan("pipx install pycowsay==9.9", plain).kind, "manual");
  assert.equal(plan("pipx install cowsay", injected).kind, "manual");
  assert.equal(plan("pipx inject cowsay pycowsay", plain).kind, "manual");
  assert.equal(plan("pipx install --force pycowsay", plain).kind, "manual");
  assert.equal(adapter.plan(evidence("pipx install pycowsay", result.scope)[0], { status: "installed", fingerprint: { ...plain.fingerprint, immutableId: "bogus" }, installedAt: null }).kind, "manual");
});

test("custom homes are inspected under their own scope but never planned", async (t) => {
  const home = disposableHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = createPipxAdapter({ home: () => homeAt(home, true) });
  const result = await adapter.inspectCurrent(["pycowsay", "other"], replies(await load()));
  assert.ok(result.status === "ok" && result.scope === home);
  if (result.status !== "ok" || result.inspections[0].status !== "installed") return assert.fail();
  assert.match(result.inspections[0].fingerprint.immutableId!, /\|custom$/);
  assert.equal(planRemoval(adapter, evidence("pipx install pycowsay", result.scope)[0], result.inspections[0]).kind, "manual");
  assert.equal((await adapter.inspectCurrent(["x"], replies(await load()))).status === "ok", true);
});

test("injected-only packages and unlisted directories are unknown, never absent", async (t) => {
  const home = disposableHome(["cowsay", "stray"]);
  t.after(() => rm(home, { recursive: true, force: true }));
  const doc = await load();
  delete doc.venvs.pycowsay;
  delete doc.venvs["pycowsay@2"];
  const adapter = createPipxAdapter({ home: () => homeAt(home) });
  const result = await adapter.inspectCurrent(["pycowsay", "stray", "cowsay", "other"], replies(doc));
  assert.ok(result.status === "ok");
  if (result.status !== "ok") return;
  assert.deepEqual(result.inspections.map(({ status }) => status), ["unknown", "unknown", "installed", "absent"]);
  assert.match((result.inspections[0] as { reason: string }).reason, /injected/);
});

test("multiple Python versions stay distinct environments", async (t) => {
  const home = disposableHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const doc = await load();
  doc.venvs["pycowsay@2"].metadata.python_version = "Python 3.12.1";
  const adapter = createPipxAdapter({ home: () => homeAt(home) });
  const result = await adapter.inspectCurrent(["pycowsay", "pycowsay@2"], replies(doc));
  assert.ok(result.status === "ok" && result.inspections.every(({ status }) => status === "installed"));
  if (result.status !== "ok") return;
  const [a, b] = result.inspections as Extract<Inspection, { status: "installed" }>[];
  assert.notEqual(a.fingerprint.instanceId, b.fingerprint.instanceId);
  assert.match(b.fingerprint.instanceId!, /Python 3\.12\.1/);
});

test("a missing venv, malformed metadata or unusable inventory is unknown", async (t) => {
  const home = disposableHome(["cowsay", "pycowsay"]);
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = createPipxAdapter({ home: () => homeAt(home) });
  const missing = await adapter.inspectCurrent(["pycowsay@2", "pycowsay"], replies(await load()));
  assert.ok(missing.status === "ok" && missing.inspections[0].status === "unknown" && missing.inspections[1].status === "installed");
  const doc = await load();
  doc.venvs.pycowsay.metadata.main_package.package = "somethingelse";
  const changed = await adapter.inspectCurrent(["pycowsay", "somethingelse"], replies(doc));
  assert.ok(changed.status === "ok" && changed.inspections[0].status === "unknown" && changed.inspections[1].status === "absent");
  assert.equal((await adapter.inspectCurrent(["pycowsay"], { async run() { return { status: "ok", executable: fixtureExecutable, executableStamp, stdout: "[]" }; } })).status, "unknown");
  assert.equal(parsePipxList("{}"), undefined);
  // no home directory: nothing can be installed, and pipx is not asked to create one
  const none = createPipxAdapter({ home: () => homeAt(join(home, "nothing")) });
  const probe = replies({});
  const absent = await none.inspectCurrent(["pycowsay"], probe);
  assert.ok(absent.status === "ok" && absent.inspections[0].status === "absent" && probe.calls.length === 0);
  assert.equal((await createPipxAdapter({ home: () => ({ reason: "unsupported" }) }).inspectCurrent(["x"], probe)).status, "unknown");
});

test("revalidation reports a changed target, a replaced directory or a source change as unknown", async (t) => {
  const home = disposableHome();
  t.after(() => rm(home, { recursive: true, force: true }));
  const adapter = createPipxAdapter({ home: () => homeAt(home) });
  const doc = await load();
  const first = await adapter.inspectCurrent(["pycowsay"], replies(doc));
  assert.ok(first.status === "ok" && first.inspections[0].status === "installed");
  if (first.status !== "ok" || first.inspections[0].status !== "installed") return;
  const { fingerprint } = first.inspections[0];
  assert.equal((await adapter.revalidate(fingerprint, replies(doc))).status, "installed");
  const upgraded = await load();
  upgraded.venvs.pycowsay.metadata.main_package.package_version = "9.9.9";
  assert.equal((await adapter.revalidate(fingerprint, replies(upgraded))).status, "unknown");
  const source = await load();
  source.venvs.pycowsay.metadata.main_package.package_or_url = "/fixture/local/pycowsay";
  assert.equal((await adapter.revalidate(fingerprint, replies(source))).status, "unknown");
  await rename(join(home, "venvs", "pycowsay"), join(home, "old"));
  await mkdir(join(home, "venvs", "pycowsay"));
  assert.equal((await adapter.revalidate(fingerprint, replies(doc))).status, "unknown");
  await rm(join(home, "venvs", "pycowsay"), { recursive: true });
  assert.equal((await adapter.revalidate(fingerprint, replies(doc))).status, "unknown");
  assert.equal((await adapter.revalidate({ ...fingerprint, scope: "/fixture/elsewhere" }, replies(doc))).status, "unknown");
});

test("resolves pipx home from the process environment only", () => {
  const base = disposableHome([]);
  try {
    const fallback = defaultPipxHome({}, base);
    assert.deepEqual(fallback, { home: join(base, ".local", "pipx"), custom: false, binDir: join(base, ".local", "bin"), manDir: join(base, ".local", "share", "man") });
    const custom = defaultPipxHome({ PIPX_HOME: join(base, "custom") }, base);
    assert.ok("home" in custom && custom.custom && custom.home === join(base, "custom"));
    const bin = defaultPipxHome({ PIPX_BIN_DIR: join(base, "b") }, base);
    assert.ok("home" in bin && bin.custom);
    for (const env of [{ PIPX_HOME: "relative" }, { PIPX_HOME: join(base, "with space") }]) assert.ok("reason" in defaultPipxHome(env, base));
    mkdirSync(join(base, ".local", "share", "pipx"), { recursive: true });
    assert.ok("reason" in defaultPipxHome({}, base));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

async function temp(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-pipx-run-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("TUI removal pins the inspected pipx and verifies the exact environment disappears", async (t) => {
  const base = await temp(t);
  const home = join(base, "pipx-home");
  const bin = join(base, "bin");
  const executable = join(bin, "pipx");
  const current = join(base, "list.json");
  const log = join(base, "uninstall.log");
  await mkdir(join(home, "venvs", "pycowsay"), { recursive: true });
  await mkdir(join(home, "venvs", "pycowsay@2"), { recursive: true });
  await mkdir(bin);
  const doc = await load();
  await writeFile(current, JSON.stringify(doc));
  const remaining = { ...doc, venvs: { "pycowsay@2": doc.venvs["pycowsay@2"] } };
  await writeFile(join(base, "after.json"), JSON.stringify(remaining));
  await writeFile(executable, `#!/bin/sh
if [ "$1" = "list" ]; then /bin/cat '${current}'; exit 0; fi
/usr/bin/printf '%s\\n' "$@" > '${log}'
/bin/rm -rf '${join(home, "venvs", "pycowsay")}'
/bin/cp '${join(base, "after.json")}' '${current}'
exit 0
`, { mode: 0o755 });
  const runtime = async () => ({ trustedRoots: [base], binDirectories: [bin] });
  const pipx = createPipxAdapter({ home: () => homeAt(home), runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: pipx.probeDefinitions() });
  const result = await pipx.inspectCurrent(["pycowsay"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  await mkdir(join(base, "agent"));
  const executor = await pipx.createExecutor!(inspection.fingerprint, createDecisionStore({ agentDir: join(base, "agent") }));
  assert.ok(executor);
  const [item] = evidence("pipx install pycowsay", result.scope);
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }), { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), ["uninstall", "pycowsay"]);
  const rest = await pipx.inspectCurrent(["pycowsay", "pycowsay@2"], probe);
  assert.ok(rest.status === "ok" && rest.inspections[0].status === "absent" && rest.inspections[1].status === "installed");
});
