import assert from "node:assert/strict";
import { test } from "node:test";
import { planRemoval, sameFingerprint, sameIdentity, type InstallEvidence, type InstallFingerprint } from "../src/contracts.ts";
import { fakeManager, fakeProbe } from "../fixtures/fake-manager.ts";

const fingerprint: InstallFingerprint = {
  manager: "fixture",
  scope: "/fixture/prefix-a",
  normalizedName: "@scope/thing",
  executable: "/fixture/bin/manager",
  location: "/fixture/prefix-a/@scope/thing",
  version: "1.2.3",
  immutableId: "revision-1",
};
const evidence: InstallEvidence = {
  manager: "fixture",
  identity: fingerprint,
  requestedName: "@scope/thing",
  normalizedName: "@scope/thing",
  requestedVersion: "latest",
  uncertainty: [],
  manualOnly: false,
  command: {
    call: {
      sessionId: "fixture-session", sessionPath: "/fixture/session.jsonl", callId: "call-1",
      cwd: "/fixture/project", timestamp: 1_700_000_000_000,
      command: "fixture-install @scope/thing@latest", result: { isError: false, exitCode: 0 },
    },
    argv: ["fixture-install", "@scope/thing@latest"],
    context: { cwd: "/fixture/project", virtualEnv: null, sudo: false, scopeOverrides: {} },
    uncertainty: [],
  },
};

test("identity distinguishes prefixes, managers, and namespaced packages", () => {
  assert.equal(sameIdentity(fingerprint, { ...fingerprint }), true);
  for (const change of [{ scope: "/fixture/prefix-b" }, { normalizedName: "thing" },
    { normalizedName: "@other/thing" }, { manager: "other" }]) {
    assert.equal(sameIdentity(fingerprint, { ...fingerprint, ...change }), false);
  }
});

test("fingerprint comparison detects version, scope, executable, location, and immutable ID changes", () => {
  assert.equal(sameFingerprint(fingerprint, { ...fingerprint }), true);
  for (const change of [{ version: "1.2.4" }, { version: null }, { scope: "/fixture/prefix-b" },
    { executable: "/fixture/bin/other" }, { location: "/other" }, { immutableId: "revision-2" },
    { immutableId: undefined }]) {
    assert.equal(sameFingerprint(fingerprint, { ...fingerprint, ...change }), false);
  }
});

test("fake adapter batches distinct scopes and probes fresh state separately", async () => {
  const other = { ...fingerprint, scope: "/fixture/prefix-b", location: "/fixture/prefix-b/@scope/thing", version: "2.0.0" };
  const missing = { ...fingerprint, normalizedName: "@other/thing" };
  const manager = fakeManager([fingerprint, other], evidence);
  const { probe, calls } = fakeProbe({ status: "ok", stdout: "", executable: fingerprint.executable }, { status: "unknown", reason: "timeout" });
  const [detected] = manager.detect(evidence.command);
  const results = await manager.inspect([fingerprint, other, missing], probe);
  assert.equal(detected.requestedVersion, "latest");
  assert.deepEqual(results, [
    { status: "installed", fingerprint, installedAt: null },
    { status: "installed", fingerprint: other, installedAt: null },
    { status: "absent", identity: missing },
  ]);
  assert.equal(calls.length, 1);
  const fresh = await manager.revalidate(fingerprint, probe);
  assert.equal(fresh.status, "unknown");
  assert.deepEqual(calls.map(({ id }) => id), ["fixture.inventory", "fixture.revalidate"]);
});

test("absent, unknown, unscoped, sudo, and uncertain evidence cannot produce runnable plans", () => {
  const adapter = fakeManager([fingerprint], evidence);
  let plans = 0;
  const manager: typeof adapter = { ...adapter, plan: (...args) => { plans++; return adapter.plan(...args); } };
  const unknown = { status: "unknown", identity: fingerprint, reason: "Inventory unavailable" } as const;
  const installed = { status: "installed", fingerprint, installedAt: null } as const;

  // @ts-expect-error Direct adapter planning requires an installed inspection, not unknown.
  const rejectUnknown = () => adapter.plan(evidence, unknown);
  void rejectUnknown;
  assert.deepEqual(planRemoval(manager, evidence, unknown), { kind: "manual", reason: "Inventory unavailable" });
  assert.equal(planRemoval(manager, evidence, { status: "absent", identity: fingerprint }).kind, "manual");
  for (const item of [{ ...evidence, identity: null }, { ...evidence, manualOnly: true },
    { ...evidence, identity: { ...fingerprint, scope: "/fixture/prefix-b" } },
    { ...evidence, command: { ...evidence.command, context: { ...evidence.command.context, sudo: true } } },
    { ...evidence, uncertainty: ["execution"] as const }]) {
    assert.equal(planRemoval(manager, item, installed).kind, "manual");
  }
  assert.equal(plans, 0);
  assert.deepEqual(planRemoval(manager, evidence, installed), {
    kind: "argv", executable: fingerprint.executable, args: ["fixture-remove", "@scope/thing"],
  });
  assert.equal(plans, 1);
});
