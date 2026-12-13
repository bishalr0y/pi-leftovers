import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reconcile } from "../src/confidence.ts";
import type { InstallEvidence, InstalledInspection, InstallIdentity } from "../src/contracts.ts";
import { createDecisionStore, decisionSessionReference, keptIdentities, type DecisionStore, type VerifiedRemoval } from "../src/state.ts";

const timestamp = 1_740_000_000_000;
const a = { manager: "npm", scope: "/fixture/one prefix", normalizedName: "@scope/tool" };
const b = { ...a, scope: "/fixture/two" };
const shellCall = {
  sessionId: "private-session-id", sessionPath: "/private/session.jsonl", callId: "private-tool-id", cwd: "/private/project",
  command: "TOKEN=fixture-secret npm i -g @scope/tool", timestamp, result: { isError: false, exitCode: 0 },
};
const session = decisionSessionReference(shellCall);

async function fixture(t: TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-leftovers-state-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, "leftovers");
  const state = join(dir, "state.json");
  const lock = join(dir, ".state.lock");
  return { agentDir, dir, state, lock };
}

function present(id: InstallIdentity, version = "1.2.3"): InstalledInspection {
  return { status: "installed", installedAt: timestamp, fingerprint: { ...id, version,
    executable: "/private/executable", location: "/private/package-location" } };
}

function proof(id: InstallIdentity): VerifiedRemoval {
  return { before: present(id), after: { status: "absent", identity: id }, exitCode: 0, session };
}

async function loaded(store: DecisionStore) {
  const result = await store.read();
  assert.equal(result.status, "ok");
  assert.equal(result.canReviewDestructively, true);
  return result.state;
}

test("round trips scoped keeps, duplicate keep is idempotent, and unkeep is exact", async (t) => {
  const { agentDir, dir, state } = await fixture(t);
  let at = timestamp;
  const store = createDecisionStore({ agentDir, now: () => at++ });
  assert.deepEqual(await loaded(store), { version: 1, entries: [] });
  await assert.rejects(stat(dir), { code: "ENOENT" }); // listing, Skip and Stop need no mutation
  await store.keep(a, session);
  const first = await readFile(state);
  await store.keep(a, decisionSessionReference({ ...shellCall, callId: "different" }));
  assert.deepEqual(await readFile(state), first);
  await store.keep(b, session);
  const reopened = createDecisionStore({ agentDir });
  assert.deepEqual(keptIdentities(await loaded(reopened)), [a, b]);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(state)).mode & 0o777, 0o600);
  await reopened.unkeep(a);
  const snapshot = await readFile(state);
  await reopened.unkeep(a);
  assert.deepEqual(await readFile(state), snapshot);
  assert.deepEqual(keptIdentities(await loaded(createDecisionStore({ agentDir }))), [b]);
});

test("only a successful matching absence is recorded and history does not suppress a reinstall", async (t) => {
  const { agentDir, dir, state } = await fixture(t);
  const store = createDecisionStore({ agentDir, now: () => timestamp });
  for (const invalid of [
    { ...proof(b), exitCode: 1 }, { ...proof(b), exitCode: null }, { ...proof(b), after: present(b) },
    { ...proof(b), after: { status: "unknown", identity: b, reason: "private-tool-output" } as const },
    { ...proof(b), after: { status: "absent", identity: a } as const },
  ]) await assert.rejects(store.recordVerifiedRemoval(invalid), /not verified absent/);
  await assert.rejects(stat(dir), { code: "ENOENT" });
  await store.keep(a, session);
  await store.recordVerifiedRemoval(proof(b));
  await store.recordVerifiedRemoval(proof(a));
  let stateData = await loaded(store);
  assert.deepEqual(keptIdentities(stateData), [a]);
  assert.deepEqual(stateData.entries.find(({ identity }) => identity.scope === b.scope)?.removals, [{ at: timestamp, session }]);
  const attempt: InstallEvidence = {
    command: { call: shellCall, argv: ["npm", "i", "-g", b.normalizedName], uncertainty: [], context: {
      cwd: shellCall.cwd, virtualEnv: null, scopeOverrides: {}, sudo: false,
    } }, identity: b, manager: b.manager, normalizedName: b.normalizedName, requestedName: b.normalizedName,
    uncertainty: [], manualOnly: false,
  };
  const [reinstalled] = reconcile({ evidence: [attempt], inspections: [present(b, "2.0.0")], kept: keptIdentities(stateData), now: () => timestamp });
  assert.equal(reinstalled.removal.eligible, true);
  await store.unkeep(a);
  stateData = await loaded(createDecisionStore({ agentDir }));
  assert.deepEqual(keptIdentities(stateData), []);
  assert.equal(stateData.entries.find(({ identity }) => identity.scope === a.scope)?.removals.length, 1);
  const text = await readFile(state, "utf8");
  for (const privateText of [
    "private-session-id", "private-tool-id", "/private/", "TOKEN", "fixture-secret", "private-tool-output", "1.2.3", "fingerprint", "executable",
  ]) assert.ok(!text.includes(privateText), privateText);
});

test("interrupted write leaves committed bytes intact and abandoned locks fail closed", async (t) => {
  const { agentDir, dir, state, lock } = await fixture(t);
  const initial = createDecisionStore({ agentDir, lockWaitMs: 20 });
  await initial.keep(a, session);
  const previous = await readFile(state);
  const controller = new AbortController();
  const interrupted = createDecisionStore({ agentDir, now: () => { controller.abort(); return timestamp; } });
  await assert.rejects(interrupted.keep(b, session, controller.signal), { name: "AbortError" });
  assert.deepEqual(await readFile(state), previous);
  assert.deepEqual(await readdir(dir), ["state.json"]);

  // Model a process exit after it wrote part of a temporary file, before rename.
  const partial = join(dir, ".state.interrupted.tmp");
  await mkdir(lock, { mode: 0o700 });
  await writeFile(partial, "{partial", { mode: 0o600 });
  const blocked = await initial.read();
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.canReviewDestructively, false);
  assert.match(blocked.warning, /locked.*verify no writer/);
  await assert.rejects(initial.keep(b, session), /locked/);
  assert.deepEqual(await readFile(state), previous);
  await rm(lock, { recursive: true }); // maintenance: the simulated writer is no longer live
  assert.deepEqual(keptIdentities(await loaded(initial)), [a]);
  await initial.keep(b, session);
  assert.deepEqual(keptIdentities(await loaded(initial)), [a, b]);
  assert.equal(await readFile(partial, "utf8"), "{partial");
});

test("concurrent store instances preserve independent scope changes and shared history", async (t) => {
  const { agentDir, dir } = await fixture(t);
  const stores = Array.from({ length: 12 }, () => createDecisionStore({ agentDir, lockWaitMs: 5000 }));
  const ids = stores.slice(0, 6).map((_, index) => ({ ...a, scope: `/fixture/distinct-${index}` }));
  await Promise.all(stores.map((store, index) => index < ids.length ? store.keep(ids[index], session) : store.recordVerifiedRemoval(proof(b))));
  const snapshot = await loaded(stores[0]);
  assert.deepEqual(new Set(keptIdentities(snapshot).map(({ scope }) => scope)), new Set(ids.map(({ scope }) => scope)));
  assert.equal(snapshot.entries.find(({ identity }) => identity.scope === b.scope)?.removals.length, 6);
  await Promise.all(ids.map((identity, index) => stores[index].unkeep(identity)));
  assert.equal((await loaded(stores[0])).entries.length, 1);
  assert.deepEqual(await readdir(dir), ["state.json"]);
});

test("corrupt schemas and unsafe files never silently reset state", async (t) => {
  const { agentDir, dir, state } = await fixture(t);
  await mkdir(dir, { mode: 0o700 });
  const store = createDecisionStore({ agentDir });
  const duplicate = { identity: a, removals: [{ at: timestamp, session }] };
  for (const damaged of ["{private-data", '{"version":999,"entries":[]}', JSON.stringify({ version: 1, entries: [duplicate, duplicate] })]) {
    await writeFile(state, damaged, { mode: 0o600 });
    const value = await store.read();
    assert.equal(value.status, "blocked");
    assert.equal(value.canReviewDestructively, false);
    assert.match(value.warning, /corrupt or unsupported/);
    assert.doesNotMatch(value.warning, /private-data/);
    await assert.rejects(store.keep(a, session), /corrupt or unsupported/);
    assert.equal(await readFile(state, "utf8"), damaged);
  }
  await chmod(state, 0o644);
  const insecure = await store.read();
  assert.equal(insecure.canReviewDestructively, false);
  if (insecure.status === "blocked") assert.match(insecure.warning, /not a private/);
  const other = join(agentDir, "unrelated");
  await writeFile(other, "leave alone");
  await rm(state);
  await symlink(other, state);
  assert.equal((await store.read()).canReviewDestructively, false);
  await assert.rejects(store.keep(a, session), /not a private/);
  assert.equal(await readFile(other, "utf8"), "leave alone");
});
