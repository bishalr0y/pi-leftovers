import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { InstallEvidence, InstalledInspection, Inspection, Manager, ProbeResult, RemovalPlan } from "../src/contracts.ts";
import { readEvidenceCall, scanEvidence } from "../src/evidence-cache.ts";
import { npmEvidenceDetector } from "../src/managers/npm.ts";
import { createNpmManager } from "../src/npm-inventory.ts";
import { npmProbeDefinitions } from "../src/npm-probes.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { createNpmRemovalExecutor, createRemovalExecutor, type RemovalExecutor, type RemovalProposal, type RemovalReview } from "../src/removal.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore, decisionSessionReference, type DecisionRead, type VerifiedRemoval } from "../src/state.ts";

const when = 1_740_000_000_000;
const id = { manager: "npm", scope: "/fixture/prefix", normalizedName: "@scope/tool" };
const executable = "/fixture/node/lib/node_modules/npm/bin/npm-cli.js";
const stamp = "a".repeat(64);
const installed: InstalledInspection = { status: "installed", installedAt: when,
  fingerprint: { ...id, executable, executableStamp: stamp, instanceId: "observed-dir-and-manifest-1",
    location: `${id.scope}/lib/node_modules/${id.normalizedName}`, version: "1.2.3" } };
const absent: Inspection = { status: "absent", identity: id };
const unknown: Inspection = { status: "unknown", identity: id, reason: "private-output" };
const fakeOutput: ProbeResult = { status: "ok", executable, executableStamp: stamp, stdout: "private-output" };
const empty: DecisionRead = { status: "ok", canReviewDestructively: true, state: { version: 1, entries: [] } };

function evidence(command = "npm i -g @scope/tool@1.2.3"): InstallEvidence {
  const [segment] = parseShellCall({
    sessionId: "fixture", sessionPath: "/fixture/session.jsonl", callId: "call-1", timestamp: when, cwd: "/fixture/work",
    command, result: { isError: false, exitCode: 0 },
  });
  const [material] = createNpmManager().detect(segment);
  assert.ok(material);
  return { ...material, identity: id };
}

function harness({ queue = [installed, absent], result = fakeOutput, reads = [empty], plans, recordError = false }: {
  queue?: Inspection[];
  result?: ProbeResult;
  reads?: DecisionRead[];
  plans?: RemovalPlan[];
  recordError?: boolean;
} = {}) {
  const attempts: RemovalProposal[] = [];
  const history: VerifiedRemoval[] = [];
  const events: string[] = [];
  const manager: Manager = {
    ...createNpmManager(),
    async revalidate() {
      events.push("revalidate");
      const value = queue.shift();
      assert.ok(value, "unexpected revalidation");
      return value;
    },
  };
  const executor = createRemovalExecutor({
    targets: [installed.fingerprint], now: () => when, manager: plans ? { ...manager, plan: () => plans.shift()! } : manager,
    probe: { run: async () => assert.fail("fixture should use fake revalidation") },
    state: {
      async read() { events.push("read-state"); return reads.length > 1 ? reads.shift()! : reads[0]; },
      async recordVerifiedRemoval(item) {
        events.push("history");
        if (recordError) throw new Error("private-state-error");
        history.push(item);
      },
    },
    async invoke(proposal) { events.push("invoke"); attempts.push(proposal); return result; },
  });
  return { executor, events, attempts, history };
}

function row(overrides: Partial<RemovalReview> = {}): RemovalReview {
  return { mode: "tui", evidence: evidence(), inspection: installed, ...overrides };
}

async function ready(executor: RemovalExecutor, review = row()) {
  const decision = await executor.prepare(review);
  assert.equal(decision.status, "ready");
  return decision.proposal;
}

const changed = (change: Partial<InstalledInspection["fingerprint"]>): InstalledInspection => ({
  ...installed, fingerprint: { ...installed.fingerprint, ...change },
});

test("requires an explicit local TUI Remove decision bound to one immutable proposal", async () => {
  for (const mode of ["rpc", "print", "json"] as const) {
    const { executor, attempts, events } = harness();
    assert.equal((await executor.prepare(row({ mode }))).status, "blocked");
    assert.deepEqual(events, []);
    const proposal = await ready(executor);
    assert.equal((await executor.execute({ mode, choice: "remove", proposal })).status, "blocked");
    assert.deepEqual(attempts, []);
  }
  for (const choice of ["skip", "stop", "keep", undefined] as const) {
    const { executor, attempts, events } = harness();
    const proposal = await ready(executor);
    assert.ok(Object.isFrozen(proposal) && Object.isFrozen(proposal.plan.args) && Object.isFrozen(proposal.fingerprint));
    assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal: { ...proposal } })).status, "blocked");
    assert.equal((await executor.execute({ mode: "tui", choice, proposal })).status, "blocked");
    assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal })).status, "blocked");
    assert.deepEqual(attempts, []);
    assert.deepEqual(events, ["read-state"]);
  }
});

test("unsafe evidence, unapproved actions, malformed arguments and untrusted paths do not reach invocation", async () => {
  for (const review of [
    row({ inspection: unknown }), row({ inspection: absent }), row({ evidence: { ...evidence(), identity: null } }),
    row({ evidence: { ...evidence(), uncertainty: ["execution"] } }), row({ evidence: { ...evidence(), manualOnly: true } }),
    row({ evidence: evidence("sudo npm i -g @scope/tool@1.2.3") }), row({ evidence: evidence("npm i -g @scope/tool@latest") }),
    row({ inspection: changed({ executable: "/tmp/untrusted/npm" }) }), row({ inspection: changed({ location: "/untrusted/target" }) }),
    row({ inspection: changed({ scope: "/other/scope" }) }), row({ inspection: changed({ normalizedName: "--force" }) }),
    row({ inspection: changed({ executableStamp: undefined }) }), row({ inspection: changed({ instanceId: undefined }) }),
  ]) {
    const { executor, attempts } = harness();
    assert.equal((await executor.prepare(review)).status, "blocked");
    assert.deepEqual(attempts, []);
  }
  const valid = createNpmManager().plan(evidence(), installed);
  assert.equal(valid.kind, "argv");
  for (const plan of [
    { kind: "manual", reason: "manual" }, { kind: "file", root: "/fixture", targets: [] },
    { ...valid, args: [...valid.args, "--force"] }, { ...valid, args: valid.args.map((arg) => arg === id.normalizedName ? "a;echo" : arg) },
    { ...valid, args: valid.args.filter((arg) => arg !== "--offline") }, { ...valid, executable: "/bin/sh" },
  ] as RemovalPlan[]) {
    const { executor, attempts } = harness({ plans: [plan] });
    assert.equal((await executor.prepare(row())).status, "blocked");
    assert.deepEqual(attempts, []);
  }
});

test("fresh inspection and current eligibility block changed targets before the runner is called", async () => {
  for (const observed of [
    absent, unknown, changed({ executable: "/other/npm" }), changed({ executableStamp: "b".repeat(64) }),
    changed({ scope: "/another/prefix" }), changed({ normalizedName: "@scope/replacement" }), changed({ location: "/elsewhere" }),
    changed({ version: "4.0.0" }), changed({ instanceId: "same-version-replacement" }), changed({ immutableId: "new-id" }),
    { ...installed, installedAt: when + 1 },
  ]) {
    const { executor, attempts, history } = harness({ queue: [observed] });
    const proposal = await ready(executor);
    assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal })).status, "blocked");
    assert.deepEqual(attempts, []);
    assert.deepEqual(history, []);
  }
  const kept: DecisionRead = { status: "ok", canReviewDestructively: true, state: { version: 1, entries: [
    { identity: id, kept: { at: when, session: decisionSessionReference(evidence().command.call) }, removals: [] },
  ] } };
  for (const state of [kept, { status: "blocked", canReviewDestructively: false, warning: "corrupt" } as const]) {
    const { executor, attempts } = harness({ reads: [empty, state] });
    const proposal = await ready(executor);
    assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal })).status, "blocked");
    assert.deepEqual(attempts, []);
  }
  const plan = createNpmManager().plan(evidence(), installed);
  const { executor, attempts } = harness({ plans: [plan, { kind: "manual", reason: "changed plan" }] });
  const proposal = await ready(executor);
  assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal })).status, "blocked");
  assert.deepEqual(attempts, []);
});

test("one approved argv invocation is followed by absence verification and history", async () => {
  const { executor, attempts, events, history } = harness();
  const proposal = await ready(executor);
  const result = await executor.execute({ mode: "tui", choice: "remove", proposal });
  assert.deepEqual(result, { status: "removed", historyRecorded: true });
  assert.deepEqual(attempts, [proposal]);
  assert.deepEqual(events, ["read-state", "revalidate", "read-state", "invoke", "revalidate", "history"]);
  assert.deepEqual(history, [{ before: installed, after: absent, exitCode: 0, session: decisionSessionReference(evidence().command.call) }]);
  assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal })).status, "blocked");
  assert.equal(attempts.length, 1);
});

test("failed invocation and ambiguous or inconsistent postchecks never record success", async () => {
  for (const check of [unknown, installed, { status: "absent", identity: { ...id, scope: "/other" } } as const]) {
    const { executor, attempts, history } = harness({ queue: [installed, check] });
    const proposal = await ready(executor);
    const result = await executor.execute({ mode: "tui", choice: "remove", proposal });
    assert.equal(result.status, "unverified");
    assert.doesNotMatch(JSON.stringify(result), /private-output/);
    assert.equal(attempts.length, 1);
    assert.deepEqual(history, []);
  }
  for (const reason of ["failed", "timeout", "cancelled", "output-limit"] as const) {
    const { executor, events, history } = harness({ result: { status: "unknown", reason }, queue: [installed] });
    const proposal = await ready(executor);
    assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal })).status, "failed");
    assert.deepEqual(events, ["read-state", "revalidate", "read-state", "invoke"]);
    assert.deepEqual(history, []);
  }
  const { executor } = harness({ recordError: true });
  const result = await executor.execute({ mode: "tui", choice: "remove", proposal: await ready(executor) });
  assert.deepEqual(result, { status: "removed", historyRecorded: false, warning: "Removal was verified, but history could not be saved." });
});

test("production wiring pins a fake npm and rejects changed source before making one scoped invocation", async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-removal-")));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const bin = join(temp, "bin");
  const agentDir = join(temp, "agent");
  const project = join(agentDir, "sessions", "--fixture--");
  const scope = join(temp, "prefix with space");
  const npmRoot = join(scope, "lib", "node_modules");
  const packageDir = join(npmRoot, id.normalizedName);
  const log = join(temp, "invocation");
  await Promise.all([mkdir(bin), mkdir(project, { recursive: true }), mkdir(packageDir, { recursive: true })]);
  await writeFile(join(bin, "node"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  await writeFile(join(bin, "npm"), `#!/bin/sh
    for arg in "$@"; do
      case "$arg" in
        root) printf '%s\\n' '${npmRoot}'; exit 0;;
        ls)
          if [ -d '${packageDir}' ]; then
            printf '%s\\n' '{"name":"lib","dependencies":{"@scope/tool":{"version":"1.2.3"}}}'
          else printf '%s\\n' '{"name":"lib"}'; fi
          exit 0;;
        uninstall)
          test "$HOME" -ef "$PWD" && test "$NO_UPDATE_NOTIFIER" = 1 || exit 3
          printf '%s\\n' "$@" > '${log}'
          /bin/mv '${packageDir}' '${join(temp, "mock-moved-package")}'
          exit $?;;
      esac
    done
    exit 5
  `, { mode: 0o700 });
  await writeFile(join(packageDir, "package.json"), '{"name":"@scope/tool","version":"1.2.3"}');
  await utimes(packageDir, when / 1000, when / 1000);
  const path = join(project, "session.jsonl");
  const time = new Date(when).toISOString();
  await writeFile(path, [
    { type: "session", id: "fixture", version: 3, cwd: "/fixture/work", timestamp: time },
    { type: "message", timestamp: time, message: { role: "assistant", content: [{
      // A trailing status report is stripped for parsing; the source check must agree.
      type: "toolCall", id: "one", name: "bash", arguments: { command: "npm i -g @scope/tool@1.2.3; echo exit=${PIPESTATUS[0]}" },
    }] } },
    { type: "message", timestamp: time, message: { role: "toolResult", toolCallId: "one", toolName: "bash", isError: false } },
  ].map((value) => JSON.stringify(value)).join("\n") + "\n");

  const authority = { trustedRoots: [temp], binDirectories: [bin] };
  const manager = createNpmManager();
  const scoped = { ...id, scope };
  const [observed] = await manager.inspect([scoped], createInventoryProbe({ ...authority, definitions: npmProbeDefinitions([scope]) }));
  assert.equal(observed.status, "installed");
  assert.ok(observed.fingerprint.executableStamp);
  const state = createDecisionStore({ agentDir });
  const executor = createNpmRemovalExecutor({ ...authority, targets: [observed.fingerprint], state });
  const review = async () => {
    const [material] = (await scanEvidence({ detectors: [npmEvidenceDetector], agentDir, readOnly: true })).evidence;
    const call = await readEvidenceCall(material.reference);
    assert.ok(call);
    const [raw] = parseShellCall(call).flatMap(manager.detect);
    return ready(executor, { mode: "tui", evidence: { ...raw, identity: scoped }, inspection: observed, reference: material.reference });
  };
  const rewritten = await review();
  const original = await readFile(path);
  await writeFile(path, original.toString().replace("npm i -g @scope/tool@1.2.3", "npm i -g other@9.9.9"));
  assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal: rewritten })).status, "blocked");
  await assert.rejects(stat(log), { code: "ENOENT" });
  await writeFile(path, original);
  const proposal = await review();
  // Pi appending to the still-open session is not a rewrite.
  await appendFile(path, "\n");
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal }), { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), proposal.plan.args);
  await assert.rejects(stat(packageDir), { code: "ENOENT" });
  const recorded = await state.read();
  assert.equal(recorded.status, "ok");
  assert.equal(recorded.state.entries[0]?.removals.length, 1);
});
