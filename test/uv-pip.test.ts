import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import { parsePipInventory } from "../src/managers/pip.ts";
import { createUvPipAdapter, detectUvPip, uvPipProbeDefinitions, uvPipUninstallArgs } from "../src/managers/uv-pip.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

type Inventory = NonNullable<ReturnType<typeof parsePipInventory>>;
const uvExecutable = "/fixture/uv/bin/uv";
const uvStamp = "e".repeat(64);
const pythonStamp = "f".repeat(64);
const fixtures = new URL("./fixtures/uv-pip/0.13.15/", import.meta.url);
const pipFixture = new URL("./fixtures/pip/21.2.4/inventory.json", import.meta.url);
const pythonFind = (await readFile(new URL("python-find.txt", fixtures), "utf8"));

async function inventory(): Promise<Inventory> {
  const parsed = parsePipInventory(await readFile(pipFixture, "utf8"));
  assert.ok(parsed);
  return parsed;
}

function answer(request: ProbeRequest, data: Inventory, found = `${data.interpreter}\n`): ProbeResult {
  if (request.parameters.length) return { status: "unknown", reason: "unsafe" };
  if (request.id === "uv-pip.python") return { status: "ok", executable: uvExecutable, executableStamp: uvStamp, stdout: found };
  if (request.id === "pip.inventory") return { status: "ok", executable: data.interpreter, executableStamp: pythonStamp, stdout: JSON.stringify(data) };
  return { status: "unknown", reason: "unsafe" };
}

function replies(data: Inventory, found?: string): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return { calls, async run(request) { calls.push(request); return answer(request, data, found); } };
}

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c", timestamp: Date.now() - 60_000,
    result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectUvPip).map((item) => scope
    ? { ...item, identity: { manager: "uv-pip", scope, normalizedName: item.normalizedName } } : item);
}

const baseline = await inventory();
assert.equal(pythonFind.trim(), baseline.interpreter, "the recorded uv python find output must match the shared pip fixture interpreter");

adapterConformance({
  adapter: createUvPipAdapter(),
  installed: ["fx-alpha", "fx-beta"],
  matching: ["uv pip install --system fx-alpha", "uv pip install fx-alpha==1.2.3 --system", "uv pip install --no-deps --system 'fx-beta[cli]'",
    "uv pip install -U --system fx.beta fx-alpha"],
  rejected: [
    "uv pip install fx-alpha", "uv tool install fx-alpha", "uvx fx-alpha", "uv pip uninstall --system fx-alpha",
    "uv pip install --system -r requirements.txt", "uv pip install --system -e .", "uv pip install --system ./local",
    "uv pip install --system https://example.invalid/pkg.whl", "uv pip install --system --python /opt/py/bin/python fx-alpha",
    "uv pip install --system -p 3.12 fx-alpha", "uv pip install --system --target ./vendor fx-alpha",
    "uv pip install --system --prefix /opt fx-alpha", "uv pip install --system --break-system-packages fx-alpha",
    ". .venv/bin/activate && uv pip install --system fx-alpha", "VIRTUAL_ENV=.venv uv pip install --system fx-alpha",
    "uv pip install --system $(id)", "echo uv pip install --system fx-alpha", "uv pip install --system --bogus fx-alpha",
  ],
  async fixture() {
    const data = await inventory();
    return { respond: (request): ProbeResult => answer(request, data) };
  },
});

test("detects --system in any position, normalizes names and versions, and keeps risky forms manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, requestedVersion, manualOnly }) =>
    [normalizedName, requestedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows("uv pip install --system Some_Pkg==1.2.3"), [["some-pkg", "Some_Pkg", "1.2.3", false]]);
  assert.deepEqual(rows("uv pip install Some_Pkg==1.2.3 --system"), [["some-pkg", "Some_Pkg", "1.2.3", false]]);
  assert.deepEqual(rows("uv pip install --system 'a.b>=1,<2' c_d"), [["a-b", "a.b", ">=1,<2", false], ["c-d", "c_d", undefined, false]]);
  for (const risky of [
    "sudo uv pip install --system demo", "UV_INDEX_URL=https://example.invalid/simple uv pip install --system demo",
    "uv pip install --system --index-url https://example.invalid/simple demo", "uv pip install --system --no-index demo",
    "uv pip install --system demo; echo done",
  ]) assert.deepEqual(rows(risky).map((row) => row[3]), [true], risky);
  for (const ignored of ["uv pip install demo", "uv pip install --no-system demo", "uv pip sync --system requirements.txt", "uv --system pip install demo"]) {
    assert.deepEqual(rows(ignored), [], ignored);
  }
});

test("inspection binds uv's selected interpreter to the inspected metadata and separates absent from failed", async () => {
  const data = await inventory();
  const adapter = createUvPipAdapter();
  const p = replies(data);
  const result = await adapter.inspectCurrent(["fx-alpha", "missing"], p);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.scope, data.interpreter);
  assert.deepEqual(p.calls.map(({ id }) => id).sort(), ["pip.inventory", "uv-pip.python"], "one inspection per interpreter, regardless of names");
  const [alpha, missing] = result.inspections;
  assert.ok(alpha.status === "installed" && alpha.fingerprint.version === "1.2.3" && alpha.fingerprint.executable === uvExecutable);
  assert.equal(missing.status, "absent");

  const drift = await adapter.inspectCurrent(["fx-alpha"], replies(data, "/fixture/other-python/bin/python3\n"));
  assert.equal(drift.status, "unknown", "uv selecting another interpreter is scope drift, never a verdict");
  const venv = await adapter.inspectCurrent(["fx-alpha"], replies({ ...data, virtualEnvironment: true }));
  assert.equal(venv.status, "unknown");
  const incomplete = await adapter.inspectCurrent(["missing"], replies({ ...data, complete: false }));
  assert.ok(incomplete.status === "ok" && incomplete.inspections[0].status === "unknown");
  for (const failing of ["uv-pip.python", "pip.inventory"]) {
    const failed = await adapter.inspectCurrent(["fx-alpha"], { async run(request) {
      return request.id === failing ? { status: "unknown", reason: "unavailable" } : answer(request, data);
    } });
    assert.equal(failed.status, "unknown", `${failing} failure must not read as absence`);
  }
  const duplicate = { ...data, distributions: [...data.distributions, { ...data.distributions[0], scope: "user" as const,
    metadata: "/fixture/python-user/lib/python3.9/site-packages/fx_alpha-1.2.3.dist-info", location: "/fixture/python-user/lib/python3.9/site-packages", instance: "1:103:1:1:1" }] };
  const dup = await adapter.inspectCurrent(["fx-alpha"], replies(duplicate));
  assert.ok(dup.status === "ok" && dup.inspections[0].status === "unknown");
});

test("plans uv pip uninstall --system only for a verified system distribution that matches the evidence", async () => {
  const data = await inventory();
  const adapter = createUvPipAdapter();
  const result = await adapter.inspectCurrent(["fx-alpha", "fx-beta"], replies(data));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [system, user] = result.inspections;
  assert.ok(system.status === "installed" && user.status === "installed");
  if (system.status !== "installed" || user.status !== "installed") return;
  const plan = planRemoval(adapter, evidence("uv pip install --system fx-alpha==1.2.3", result.scope)[0], system);
  assert.deepEqual(plan, { kind: "argv", executable: uvExecutable, args: uvPipUninstallArgs("fx-alpha") });
  assert.deepEqual(uvPipUninstallArgs("fx-alpha").slice(-3), ["--system", "--", "fx-alpha"]);
  assert.ok(!uvPipUninstallArgs("x").some((arg) => /break-system|force|python-downloads=|--python$/.test(arg)));
  for (const [command, inspection] of [
    ["uv pip install --system fx-alpha==9.9.9", system], ["uv pip install --system 'fx-alpha>=1'", system],
    ["sudo uv pip install --system fx-alpha", system], ["uv pip install --system fx-beta", user],
  ] as const) assert.equal(planRemoval(adapter, evidence(command, result.scope)[0], inspection).kind, "manual", command);
  const managed = await adapter.inspectCurrent(["fx-alpha"], replies({ ...data, externallyManaged: true }));
  assert.ok(managed.status === "ok" && managed.inspections[0].status === "installed");
  if (managed.status === "ok" && managed.inspections[0].status === "installed") {
    assert.equal(planRemoval(adapter, evidence("uv pip install --system fx-alpha", managed.scope)[0], managed.inspections[0]).kind, "manual");
  }
});

test("probe argv is fixed, offline and system-only; a missing uv leaves no executor", async () => {
  const [, find] = uvPipProbeDefinitions();
  assert.deepEqual(find.args([]), ["--offline", "--no-python-downloads", "--no-config", "--color", "never", "python", "find", "--system"]);
  assert.equal(find.args(["/anything"]), undefined);
  assert.equal(find.validateOutput("/fixture/python-prefix/bin/python3\n"), true);
  assert.equal(find.validateOutput("relative/python\n"), false);
  assert.equal(find.validateOutput("/a\n/b\n"), false);
  const adapter = createUvPipAdapter({ runtime: async () => undefined });
  const data = await inventory();
  const result = await adapter.inspectCurrent(["fx-alpha"], replies(data));
  assert.equal(result.status, "ok");
  if (result.status !== "ok" || result.inspections[0].status !== "installed") return;
  assert.equal(await adapter.createExecutor!(result.inspections[0].fingerprint, createDecisionStore({ agentDir: tmpdir() })), undefined);
});

async function temp(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-uv-pip-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("TUI removal pins uv and the same interpreter, runs one fixed uninstall and verifies the metadata disappears", async (t) => {
  const base = await temp(t);
  const bin = join(base, "bin");
  const python = join(bin, "python3");
  const uv = join(bin, "uv");
  const current = join(base, "inventory.json");
  const after = join(base, "after.json");
  const log = join(base, "uninstall.log");
  const location = join(base, "site-packages");
  const metadata = join(location, "fx_alpha-1.2.3.dist-info");
  await mkdir(bin, { recursive: true });
  await mkdir(metadata, { recursive: true });
  const make = (distributions: Inventory["distributions"]): Inventory => ({
    schema: 1, interpreter: python, pythonVersion: "3.12.0", virtualEnvironment: false, externallyManaged: false,
    pipAvailable: true, complete: true, distributions,
  });
  const row = { normalizedName: "fx-alpha", name: "fx-alpha", version: "1.2.3", location, metadata, scope: "system" as const,
    mtimeMs: Date.now(), instance: "1:10:20:30:40" };
  await writeFile(current, JSON.stringify(make([row])));
  await writeFile(after, JSON.stringify(make([])));
  await writeFile(python, `#!/bin/sh\n/bin/cat '${current}'\n`, { mode: 0o755 });
  await writeFile(uv, `#!/bin/sh
case "$*" in
  *"python find --system") /usr/bin/printf '%s\\n' '${python}'; exit 0;;
  *"pip uninstall --system -- fx-alpha") /usr/bin/printf '%s\\n' "$@" > '${log}'; /bin/cp '${after}' '${current}'; exit 0;;
esac
exit 9
`, { mode: 0o755 });
  const uvExecutableReal = uv;
  const runtime = async () => ({ trustedRoots: [base], binDirectories: [bin] });
  const adapter = createUvPipAdapter({ runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: adapter.probeDefinitions() });
  const result = await adapter.inspectCurrent(["fx-alpha"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  assert.equal(result.scope, python);
  const agent = join(base, "agent");
  await mkdir(agent);
  const executor = await adapter.createExecutor!(inspection.fingerprint, createDecisionStore({ agentDir: agent }));
  assert.ok(executor);
  for (const command of ["sudo uv pip install --system fx-alpha", "uv pip install --system fx-alpha==9.9.9"]) {
    const [item] = evidence(command, result.scope);
    assert.equal((await executor.prepare({ mode: "tui", evidence: item, inspection })).status, "blocked", command);
  }
  const [item] = evidence("uv pip install --system fx-alpha==1.2.3", result.scope);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.deepEqual(prepared.proposal.plan, { kind: "argv", executable: uvExecutableReal, args: uvPipUninstallArgs("fx-alpha") });
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }), { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), uvPipUninstallArgs("fx-alpha"));
});
