import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  planRemoval, sameFingerprint, type InstallIdentity, type InstalledInspection, type Inspection, type ProbeRequest, type ProbeResult,
} from "../src/contracts.ts";
import { confirmInstall, installResults } from "../src/install-results.ts";
import { npmAdapter } from "../src/managers/npm.ts";
import { createNpmManager } from "../src/npm-inventory.ts";
import { parseShellCall } from "../src/split.ts";

const tool = "@fixture/tool";
const executable = "/fixture/bin/npm";
const manager = createNpmManager();
const identity = (scope: string, normalizedName = tool): InstallIdentity => ({ manager: "npm", scope, normalizedName });
const rootOf = (prefix: string) => join(prefix, "lib", "node_modules");
const ok = (stdout: string, program = executable): ProbeResult => ({ status: "ok", stdout, executable: program });
const readFixture = (name: string) => readFile(new URL(`./fixtures/npm/11.20.0/${name}`, import.meta.url), "utf8");
const recorded = {
  root: await readFixture("root.txt"), list: await readFixture("list.json"), targeted: await readFixture("targeted.json"),
};
const rootReply = (prefix: string) => ok(recorded.root.replace("/fixture/npm-prefix", prefix));

async function setup(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-npm-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const a = join(temp, "a");
  const b = join(temp, "b");
  async function manifest(prefix: string, name: string, version: string) {
    const path = join(rootOf(prefix), name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), JSON.stringify({ name, version }));
    return path;
  }
  await manifest(a, tool, "1.2.3");
  await manifest(a, "plain", "2.0.0");
  await manifest(b, tool, "4.0.0");
  return { a, b, temp, manifest };
}

function fakeInventoryProbe(defaultPrefix: string, responses: Partial<Record<string, (request: ProbeRequest) => ProbeResult>> = {}) {
  const requests: ProbeRequest[] = [];
  return {
    requests,
    probe: {
      async run(request: ProbeRequest) {
        requests.push(request);
        const response = responses[request.id];
        if (response) return response(request);
        if (request.id === "npm.root") return rootReply(request.parameters[0] ?? defaultPrefix);
        if (request.id === "npm.list") return ok(recorded.list);
        if (request.id === "npm.package") return ok(recorded.targeted);
        assert.fail(`Unexpected probe ID: ${request.id}`);
      },
    },
  };
}

function installed(inspection: Inspection): InstalledInspection {
  assert.equal(inspection.status, "installed");
  return inspection;
}

function evidence(command: string, scope: string) {
  const segments = parseShellCall({
    command, sessionId: "synthetic", sessionPath: "/fixture/session.jsonl", cwd: "/unrelated/project", callId: "test", timestamp: 0,
    result: { isError: false, exitCode: null },
  });
  const [item] = segments.flatMap(manager.detect);
  assert.ok(item);
  return { ...item, identity: identity(scope) };
}

test("a piped npm summary requires a unique target, success and a live install during the call", async (t) => {
  const { a } = await setup(t);
  const result = await manager.inspectCurrent([tool], fakeInventoryProbe(a).probe);
  assert.equal(result.status, "ok");
  const current = installed(result.inspections[0]);
  const start = Math.floor(current.installedAt!) - 1000;
  const command = `npm install -g ${tool} 2>&1 | tail -1`;
  const original = evidence(command, a).command.call;
  const check = (cmd: string, text: string, end = start + 2000) => confirmInstall({
    ...original, command: cmd, timestamp: start, result: { ...original.result, installs: installResults(text, end) },
  }, npmAdapter, current);
  const output = "added 41 packages in 2s";
  assert.ok(check(command, output));
  assert.ok(!check(command, "up to date in 1s"));
  assert.ok(!check(command, output, start + 100));
  assert.ok(!check(`${command}; ${command}`, output));
  assert.ok(!check(command.replace(tool, "other"), output));
  assert.ok(!check("sudo " + command, output));
  assert.ok(!check(command, output + "\n" + output));
});

test("records current scope separately and verifies scoped registry packages and absence", async (t) => {
  const { a } = await setup(t);
  const { probe, requests } = fakeInventoryProbe(a);
  const result = await manager.inspectCurrent([tool, "plain", "gone"], probe);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.scope, a);
  const scoped = installed(result.inspections[0]);
  const { instanceId, ...fingerprint } = scoped.fingerprint;
  assert.ok(instanceId);
  assert.deepEqual(fingerprint, { ...identity(a), executable, location: join(rootOf(a), tool), version: "1.2.3" });
  assert.ok(scoped.installedAt && scoped.installedAt > 0);
  assert.deepEqual(result.inspections[2], { status: "absent", identity: identity(a, "gone") });
  assert.deepEqual(requests, [{ id: "npm.root", parameters: [] }, { id: "npm.list", parameters: [] }]);
});

test("batches inventory once per verified prefix and preserves distinct versions and unknown mtime", async (t) => {
  const { a, b } = await setup(t);
  await utimes(join(rootOf(b), tool), 0, 0);
  const { probe, requests } = fakeInventoryProbe(a, {
    "npm.list": ({ parameters }) => ok(parameters[0] === b
      ? recorded.targeted.replace("1.2.3", "4.0.0") : recorded.list),
  });
  const values = await manager.inspect([identity(a), identity(b), identity(a, "plain")], probe);
  assert.deepEqual(values.map((value) => installed(value).fingerprint.version), ["1.2.3", "4.0.0", "2.0.0"]);
  assert.equal(installed(values[1]).installedAt, null);
  assert.deepEqual(requests, [
    { id: "npm.root", parameters: [a] }, { id: "npm.list", parameters: [a] },
    { id: "npm.root", parameters: [b] }, { id: "npm.list", parameters: [b] },
  ]);
});

test("cannot establish absence from failed, partial or mismatched inventory", async (t) => {
  const { a, b } = await setup(t);
  const bad: ProbeResult[] = [
    { status: "unknown", reason: "failed" }, ok("{}"), ok('{"name":"lib","problems":["missing dependency"]}'),
    ok('{"name":"lib","dependencies":{"bad":{"missing":true}}}'), ok(recorded.list, "/different/npm"),
  ];
  for (const response of bad) {
    const { probe } = fakeInventoryProbe(a, { "npm.list": () => response });
    const results = await manager.inspect([identity(a, "gone"), identity(a)], probe);
    assert.deepEqual(results.map(({ status }) => status), ["unknown", "unknown"]);
  }
  const { probe: wrongScope, requests } = fakeInventoryProbe(a, { "npm.root": () => rootReply(b) });
  assert.equal((await manager.inspect([identity(a)], wrongScope))[0].status, "unknown");
  assert.equal(requests.length, 1);
  const { probe } = fakeInventoryProbe(a, { "npm.list": () => ok('{"name":"lib"}') });
  assert.equal((await manager.inspect([identity(a)], probe))[0].status, "unknown"); // directory was not absent
});

test("package links, manifest conflicts, and path or config overrides produce no runnable plan", async (t) => {
  const { a, b, temp, manifest } = await setup(t);
  await rm(join(rootOf(a), "plain"), { recursive: true });
  const outside = await manifest(temp, "plain", "2.0.0");
  await symlink(outside, join(rootOf(a), "plain"), "dir");
  await symlink(join(rootOf(a), "@fixture"), join(rootOf(b), "@link"), "dir");
  const { probe } = fakeInventoryProbe(a);
  assert.equal((await manager.inspect([identity(a, "plain")], probe))[0].status, "unknown");
  assert.equal((await manager.inspect([identity(b, "@link/tool")], probe))[0].status, "unknown");
  const response = await manager.inspect([identity(a)], probe);
  const verified = installed(response[0]);
  for (const command of ["npm i -g @fixture/tool@2.0.0", "npm i -g @fixture/tool@latest", "sudo npm i -g @fixture/tool"]) {
    assert.equal(planRemoval(manager, evidence(command, a), verified).kind, "manual");
  }
  const safe = evidence("npm i -g @fixture/tool", a);
  assert.equal(planRemoval(manager, { ...safe, identity: null }, verified).kind, "manual");
  assert.equal(planRemoval(manager, { ...safe, identity: identity(b) }, verified).kind, "manual");
  const overridden = { ...safe, command: { ...safe.command, context: { ...safe.command.context, scopeOverrides: { PREFIX: b } } } };
  assert.equal(planRemoval(manager, overridden, verified).kind, "manual");
  await manifest(a, tool, "1.2.4");
  const [mismatched] = await manager.inspect([identity(a)], probe);
  assert.equal(mismatched.status, "unknown");
  assert.equal(planRemoval(manager, safe, mismatched).kind, "manual");
  const invalid = fakeInventoryProbe(a);
  assert.equal((await manager.inspect([identity(a, "../plain"), identity("//remote/share")], invalid.probe))[0].status, "unknown");
  assert.deepEqual(invalid.requests, []);
});

test("produces exact pinned data-only argv and reinspects the selected package fresh", async (t) => {
  const { a, manifest } = await setup(t);
  const { probe, requests } = fakeInventoryProbe(a);
  const [inspection] = await manager.inspect([identity(a)], probe);
  const verified = installed(inspection);
  assert.deepEqual(planRemoval(manager, evidence("npm i -g @fixture/tool@1.2.3", a), verified), {
    kind: "argv", executable, args: [
      "--global", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier", "--logs-max=0",
      "--loglevel=silent", "--userconfig=/dev/null", "--globalconfig=./.pi-leftovers-global-npmrc", `--prefix=${a}`, "uninstall", "--", tool,
    ],
  });
  assert.equal(requests.length, 2); // planning itself performs no I/O
  const fresh = installed(await manager.revalidate(verified.fingerprint, probe));
  assert.equal(sameFingerprint(fresh.fingerprint, verified.fingerprint), true);
  assert.deepEqual(requests.slice(2), [{ id: "npm.root", parameters: [a] }, { id: "npm.package", parameters: [tool, a] }]);

  const oldPath = join(rootOf(a), tool);
  await rm(oldPath, { recursive: true });
  await manifest(a, tool, "1.2.3");
  const replaced = installed(await manager.revalidate(verified.fingerprint, probe));
  assert.equal(replaced.fingerprint.version, verified.fingerprint.version);
  assert.equal(sameFingerprint(replaced.fingerprint, verified.fingerprint), false);

  await manifest(a, tool, "1.2.4");
  const changed = fakeInventoryProbe(a, { "npm.package": () => ok(recorded.targeted.replace("1.2.3", "1.2.4")) });
  const newer = installed(await manager.revalidate(verified.fingerprint, changed.probe));
  assert.equal(sameFingerprint(verified.fingerprint, newer.fingerprint), false);
  await rm(join(rootOf(a), tool), { recursive: true }); // simulate disappearance, not npm uninstall
  const gone = fakeInventoryProbe(a, {
    "npm.package": () => ({ status: "unknown", reason: "failed" }), "npm.list": () => ok('{"name":"lib"}'),
  });
  assert.equal((await manager.revalidate(verified.fingerprint, gone.probe)).status, "absent");
  assert.deepEqual(gone.requests.map(({ id }) => id), ["npm.root", "npm.package", "npm.list"]);
});
