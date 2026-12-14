import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import {
  createPipAdapter, detectPip, normalizeDistribution, parsePipInventory, pipUninstallArgs,
} from "../src/managers/pip.ts";
import { confirmInstall, installResults } from "../src/install-results.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const fixtureUrl = new URL("./fixtures/pip/21.2.4/inventory.json", import.meta.url);
const fixtureExecutable = "/fixture/python-prefix/bin/python3";
const executableStamp = "d".repeat(64);

type Inventory = NonNullable<ReturnType<typeof parsePipInventory>>;

function response(data: Inventory, executable = data.interpreter): ProbeResult {
  return { status: "ok", executable, executableStamp, stdout: JSON.stringify(data) };
}

function replies(data: Inventory, executable = data.interpreter): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return { calls, async run(request) {
    calls.push(request);
    return request.id === "pip.inventory" && request.parameters.length === 0
      ? response(data, executable) : { status: "unknown", reason: "unsafe" };
  } };
}

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c",
    timestamp: Date.now() - 60_000, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectPip).map((item) => scope
    ? { ...item, identity: { manager: "pip", scope, normalizedName: item.normalizedName } } : item);
}

async function fixture(): Promise<Inventory> {
  const parsed = parsePipInventory(await readFile(fixtureUrl, "utf8"));
  assert.ok(parsed);
  return parsed;
}

adapterConformance({
  adapter: createPipAdapter(),
  installed: ["fx-alpha", "fx-beta"],
  matching: ["pip install fx-alpha", "pip3 install fx-alpha==1.2.3", "python -m pip install --user fx.beta", "python3 -m pip install --user 'fx-beta[cli]'"],
  rejected: [
    "pip uninstall fx-alpha", "pip install -r requirements.txt", "pip install -e .", "pip install ./local", "pip install /tmp/pkg.whl",
    "pip install fx_alpha-1.2.3-py3-none-any.whl", "pip install https://example.invalid/pkg.whl", "pip install git+https://example.invalid/repo", ". .venv/bin/activate && pip install fx-alpha",
    ".venv/bin/pip install fx-alpha", "pip install --target ./vendor fx-alpha", "pip install --prefix /opt fx-alpha",
    "pip install --break-system-packages fx-alpha", "pip install $(id)", "echo pip install fx-alpha",
  ],
  async fixture() {
    const data = await fixture();
    return { respond: (request): ProbeResult => request.id === "pip.inventory" ? response(data, fixtureExecutable) : { status: "unknown", reason: "unsafe" } };
  },
});

test("detects supported pip forms, normalizes extras and versions, and excludes project or inherited environments", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, requestedVersion, manualOnly }) =>
    [normalizedName, requestedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows("pip install 'Some_Pkg[cli,test]==1.2.3'"), [["some-pkg", "Some_Pkg", "1.2.3", false]]);
  assert.deepEqual(rows("pip install Some_Pkg[cli,test]==1.2.3"), [["some-pkg", "Some_Pkg", "1.2.3", true]]);
  assert.deepEqual(rows("pip3 install --user one.pkg 'two_pkg>=2'"), [
    ["one-pkg", "one.pkg", undefined, false], ["two-pkg", "two_pkg", ">=2", false],
  ]);
  assert.deepEqual(rows("python -m pip install -U demo"), [["demo", "demo", undefined, false]]);
  assert.deepEqual(rows("python3 -m pip install --no-index --find-links=/fixture/wheels demo"), [["demo", "demo", undefined, false]]);
  assert.deepEqual(rows("PIP_CONFIG_FILE=/fixture/pip.conf pip install demo").map((row) => row[3]), [true]);
  assert.deepEqual(rows("sudo pip install demo").map((row) => row[3]), [true]);
  for (const command of [
    "source .venv/bin/activate && pip install demo", "VIRTUAL_ENV=.venv pip install demo", ".venv/bin/pip install demo",
    "python3 -m pip install -r requirements.txt", "pip install demo @ https://example.invalid/demo.whl",
  ]) assert.deepEqual(rows(command), [], command);
  assert.deepEqual(rows("pip install demo; echo done").map((row) => row[3]), [true]);
  assert.equal(normalizeDistribution("A..B_c"), "a-b-c");
});

test("inventory distinguishes user and system metadata, interpreter scopes, duplicates, and incomplete absence", async () => {
  const data = await fixture();
  const adapter = createPipAdapter();
  const result = await adapter.inspectCurrent(["fx-alpha", "fx-beta", "missing"], replies(data));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [system, user, missing] = result.inspections;
  assert.ok(system.status === "installed" && system.fingerprint.immutableId?.startsWith("system|unmanaged|pip|"));
  assert.ok(user.status === "installed" && user.fingerprint.immutableId?.startsWith("user|unmanaged|pip|"));
  assert.ok(system.status === "installed" && system.fingerprint.version === "1.2.3" && system.installedAt === 1_700_000_000_000);
  assert.equal(missing.status, "absent");

  const other = { ...data, interpreter: "/fixture/other-python/bin/python3" };
  const otherResult = await adapter.inspectCurrent(["fx-alpha"], replies(other));
  assert.ok(otherResult.status === "ok" && otherResult.scope !== result.scope, "two interpreters must remain distinct scopes");

  const duplicate = { ...data, distributions: [...data.distributions, { ...data.distributions[0], scope: "user" as const,
    metadata: "/fixture/python-user/lib/python3.9/site-packages/fx_alpha-1.2.3.dist-info", location: "/fixture/python-user/lib/python3.9/site-packages", instance: "1:103:1:1:1" }] };
  const duplicated = await adapter.inspectCurrent(["fx-alpha"], replies(duplicate));
  assert.ok(duplicated.status === "ok" && duplicated.inspections[0].status === "unknown");
  const incomplete = await adapter.inspectCurrent(["missing"], replies({ ...data, complete: false }));
  assert.ok(incomplete.status === "ok" && incomplete.inspections[0].status === "unknown");
  const mismatch = await adapter.inspectCurrent(["fx-alpha"], replies(data, "/fixture/other-python/bin/python3"));
  assert.equal(mismatch.status, "unknown");
});

test("plans only for matching interpreter scope, exact versions, and non-externally-managed metadata", async () => {
  const data = await fixture();
  const pip = createPipAdapter();
  const result = await pip.inspectCurrent(["fx-alpha", "fx-beta"], replies(data));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [system, user] = result.inspections;
  assert.equal(system.status, "installed");
  assert.equal(user.status, "installed");
  if (system.status !== "installed" || user.status !== "installed") return;
  assert.deepEqual(planRemoval(pip, evidence("python3 -m pip install fx-alpha==1.2.3", result.scope)[0], system),
    { kind: "argv", executable: fixtureExecutable, args: pipUninstallArgs("fx-alpha") });
  const piped = evidence("pip3 install --user fx-beta 2>&1 | grep -i success", result.scope)[0].command.call;
  const check = (output: string) => confirmInstall({ ...piped, result: { ...piped.result,
    installs: installResults(output, piped.timestamp + 5000) } }, pip, { ...user, installedAt: piped.timestamp + 2000 });
  assert.ok(check("Successfully installed fx-beta-2.0.0"));
  assert.equal(check("Successfully installed fx-beta-1.0.0"), undefined);
  assert.equal(check("Requirement already satisfied: fx-beta"), undefined);
  // A range is pinned only to pip's exact result line, never to the range itself.
  const ranged = evidence('pip3 install -U --user "fx-beta>=1.0" 2>&1 | grep -i success', result.scope)[0].command.call;
  const pinned = confirmInstall({ ...ranged, result: { ...ranged.result, installs: installResults("Successfully installed fx-beta-2.0.0", ranged.timestamp + 5000) } },
    pip, { ...user, installedAt: ranged.timestamp + 2000 });
  assert.equal(pinned?.requestedVersion, "2.0.0");
  assert.ok(pinned?.command.argv.includes("fx-beta==2.0.0"));
  assert.equal(confirmInstall({ ...ranged, result: { ...ranged.result, installs: installResults("Successfully installed fx-beta-1.5.0", ranged.timestamp + 5000) } },
    pip, { ...user, installedAt: ranged.timestamp + 2000 }), undefined);
  assert.deepEqual(planRemoval(pip, evidence("pip install --user fx-beta==2.0.0", result.scope)[0], user),
    { kind: "argv", executable: fixtureExecutable, args: pipUninstallArgs("fx-beta", user.fingerprint.location) });
  for (const [command, inspection] of [
    ["pip install --user fx-alpha", system], ["pip install fx-beta", user], ["pip install fx-alpha==9.9.9", system],
    ["pip install 'fx-alpha>=1'", system], ["sudo pip install fx-alpha", system],
  ] as const) assert.equal(planRemoval(pip, evidence(command, result.scope)[0], inspection).kind, "manual", command);
  const managed = await pip.inspectCurrent(["fx-alpha"], replies({ ...data, externallyManaged: true }));
  assert.ok(managed.status === "ok" && managed.inspections[0].status === "installed");
  if (managed.status === "ok" && managed.inspections[0].status === "installed") {
    assert.equal(planRemoval(pip, evidence("pip install fx-alpha", managed.scope)[0], managed.inspections[0]).kind, "manual");
  }
  const noPip = await pip.inspectCurrent(["fx-alpha"], replies({ ...data, pipAvailable: false }));
  assert.ok(noPip.status === "ok" && noPip.inspections[0].status === "installed");
  if (noPip.status === "ok" && noPip.inspections[0].status === "installed") {
    assert.equal(planRemoval(pip, evidence("pip install fx-alpha", noPip.scope)[0], noPip.inspections[0]).kind, "manual");
  }
});

async function temp(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-pip-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("TUI removal pins python -m pip to the inspected interpreter and verifies the same metadata disappears", async (t) => {
  const base = await temp(t);
  const root = join(base, "python");
  const bin = join(root, "bin");
  const executable = join(bin, "python3");
  const location = join(root, "lib", "python3", "site-packages");
  const metadata = join(location, "fx_alpha-1.2.3.dist-info");
  const current = join(base, "inventory.json");
  const after = join(base, "after.json");
  const log = join(base, "uninstall.log");
  await mkdir(metadata, { recursive: true });
  await mkdir(bin, { recursive: true });
  const inventory = (distributions: Inventory["distributions"]): Inventory => ({
    schema: 1, interpreter: executable, pythonVersion: "3.12.0", virtualEnvironment: false,
    externallyManaged: false, pipAvailable: true, complete: true, distributions,
  });
  const row = { normalizedName: "fx-alpha", name: "fx-alpha", version: "1.2.3", location, metadata,
    scope: "system" as const, mtimeMs: Date.now(), instance: "1:10:20:30:40" };
  await writeFile(current, JSON.stringify(inventory([row])));
  await writeFile(after, JSON.stringify(inventory([])));
  await writeFile(executable, `#!/bin/sh
if [ "$2" = "-S" ]; then /bin/cat '${current}'; exit 0; fi
/usr/bin/printf '%s\\n' "$@" > '${log}'
/bin/cp '${after}' '${current}'
exit 0
`, { mode: 0o755 });
  const runtime = async () => ({ trustedRoots: [root], binDirectories: [bin] });
  const pip = createPipAdapter({ runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: pip.probeDefinitions() });
  const result = await pip.inspectCurrent(["fx-alpha"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  const agent = join(base, "agent");
  await mkdir(agent);
  const executor = await pip.createExecutor!(inspection.fingerprint, createDecisionStore({ agentDir: agent }));
  assert.ok(executor);
  const [item] = evidence("python3 -m pip install fx-alpha==1.2.3", result.scope);
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.equal(prepared.proposal.plan.kind, "argv");
  if (prepared.proposal.plan.kind !== "argv") return;
  assert.deepEqual(prepared.proposal.plan.args, pipUninstallArgs("fx-alpha"));
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }),
    { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), pipUninstallArgs("fx-alpha"));
});
