// Shared conformance tests for every manager adapter. Lives outside test/ so the
// runner only executes it through a test file that supplies an adapter case.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import {
  planRemoval, sameFingerprint, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe,
} from "../src/contracts.ts";
import type { CurrentInventory, ManagerAdapter } from "../src/managers/types.ts";
import { parseShellCall } from "../src/split.ts";

export interface ConformanceFixture {
  /** Answers probe requests from sanitized, recorded manager output. */
  respond(request: ProbeRequest): ProbeResult;
  cleanup?(): Promise<void>;
}

export interface ConformanceCase {
  readonly adapter: ManagerAdapter;
  /** Literal global-install commands that must yield evidence. Repeat a package with incidental argv differences. */
  readonly matching: readonly string[];
  /** Project-local, malformed or hostile commands that must yield no evidence. */
  readonly rejected: readonly string[];
  /** At least two names the fixture inventory reports as installed. */
  readonly installed: readonly string[];
  readonly fixture: () => Promise<ConformanceFixture>;
}

const cwd = "/conformance/project";
const processMethods = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;

function detectAll(adapter: ManagerAdapter, command: string): InstallEvidence[] {
  const call = { command, cwd, sessionId: "conformance", sessionPath: "/conformance/session.jsonl", callId: "c1",
    timestamp: 1_700_000_000_000, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap((segment) => {
    const found = adapter.detect(segment);
    assert.ok(Array.isArray(found), "detect() must return an array synchronously");
    return [...found];
  });
}

function recorder(respond: ConformanceFixture["respond"]) {
  const calls: ProbeRequest[] = [];
  const probe: ReadOnlyProbe = { async run(request) { calls.push(request); return respond(request); } };
  return { probe, calls };
}

function ok(result: CurrentInventory): Extract<CurrentInventory, { status: "ok" }> {
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  return result as Extract<CurrentInventory, { status: "ok" }>;
}

export function adapterConformance({ adapter, matching, rejected, installed, fixture }: ConformanceCase): void {
  // Report-only adapters (no probe definitions) must never probe, report presence, or plan argv.
  const reportOnly = adapter.probeDefinitions().length === 0;
  describe(`${adapter.id} adapter conformance`, () => {
    if (reportOnly) {
      it("report-only: never probes, never claims presence or absence, never plans argv, has no executor", async () => {
        assert.equal(adapter.createExecutor, undefined);
        const { probe, calls } = recorder(() => assert.fail("report-only adapter probed"));
        const result = ok(await adapter.inspectCurrent(installed, probe));
        assert.deepEqual(result.inspections.map(({ status }) => status), installed.map(() => "unknown"));
        const fingerprint = { manager: adapter.id, scope: result.scope, normalizedName: installed[0], executable: "/x", location: "/x", version: null };
        assert.equal((await adapter.revalidate(fingerprint, probe)).status, "unknown");
        for (const command of matching) for (const evidence of detectAll(adapter, command)) {
          assert.equal(evidence.manualOnly, true, "report-only evidence must be manual-only");
          assert.equal(adapter.plan(evidence, { status: "installed", fingerprint, installedAt: null }).kind, "manual");
        }
        assert.equal(calls.length, 0);
      });
    }
    it("has a stable id and a positive integer detector cache version", () => {
      assert.match(adapter.id, /^[a-z][a-z0-9-]{0,31}$/);
      assert.ok(Number.isSafeInteger(adapter.detectorVersion) && adapter.detectorVersion >= 1);
      assert.ok(installed.length >= 2, "provide at least two installed names to prove batching");
    });

    it("matching is pure: synchronous, starts no process and never assigns an installation scope", () => {
      const saved = processMethods.map((name) => childProcess[name]);
      let started = 0;
      for (const name of processMethods) {
        (childProcess as unknown as Record<string, unknown>)[name] = () => { started++; throw new Error(`${name} during detection`); };
      }
      syncBuiltinESMExports();
      try {
        for (const command of matching) {
          const evidence = detectAll(adapter, command);
          assert.ok(evidence.length > 0, `no evidence for: ${command}`);
          for (const item of evidence) {
            assert.equal(item.manager, adapter.id);
            assert.equal(item.identity, null, "detection must not infer a scope from the transcript");
            assert.ok(adapter.isCacheableName(item.normalizedName), `uncacheable name: ${item.normalizedName}`);
          }
        }
        for (const command of rejected) assert.deepEqual(detectAll(adapter, command), [], `unexpected evidence for: ${command}`);
      } finally {
        processMethods.forEach((name, index) => { (childProcess as unknown as Record<string, unknown>)[name] = saved[index]; });
        syncBuiltinESMExports();
      }
      assert.equal(started, 0);
      for (const name of ["", "--force", "a;b", "$(id)", "../x", "/abs/path", "x y"]) {
        assert.equal(adapter.isCacheableName(name), false, `cacheable unsafe name: ${JSON.stringify(name)}`);
      }
    });

    it("inspects every name in one batch per scope", { skip: reportOnly && "report-only adapter" }, async () => {
      const data = await fixture();
      try {
        const one = recorder(data.respond);
        const single = ok(await adapter.inspectCurrent([installed[0]], one.probe));
        const many = recorder(data.respond);
        const names = [...installed, "conformance-missing"];
        const batch = ok(await adapter.inspectCurrent(names, many.probe));
        assert.ok(one.calls.length > 0);
        assert.equal(many.calls.length, one.calls.length, "probe count must not grow with the number of names");
        assert.equal(single.scope, batch.scope);
        const identities = batch.inspections.map((item) => item.status === "installed" ? item.fingerprint : item.identity);
        assert.deepEqual(identities.map(({ normalizedName }) => normalizedName).sort(), [...names].sort());
        assert.ok(identities.every(({ scope, manager }) => scope === batch.scope && manager === adapter.id));
        assert.ok(installed.every((name) => batch.inspections.some((item) => item.status === "installed" && item.fingerprint.normalizedName === name)));
      } finally { await data.cleanup?.(); }
    });

    it("a missing or failing manager is unknown, never absent", async () => {
      for (const reason of ["unavailable", "denied", "timeout", "bad-output"] as const) {
        const { probe } = recorder(() => ({ status: "unknown", reason }));
        const result = await adapter.inspectCurrent(installed, probe);
        if (result.status === "ok") assert.ok(result.inspections.every((item) => item.status === "unknown"), reason);
      }
    });

    it("revalidation probes fresh state on every call", { skip: reportOnly && "report-only adapter" }, async () => {
      const data = await fixture();
      try {
        const batch = ok(await adapter.inspectCurrent(installed, recorder(data.respond).probe));
        const found = batch.inspections.find((item): item is Extract<Inspection, { status: "installed" }> => item.status === "installed");
        assert.ok(found);
        for (let round = 0; round < 2; round++) {
          const fresh = recorder(data.respond);
          const again = await adapter.revalidate(found.fingerprint, fresh.probe);
          assert.ok(fresh.calls.length > 0, "revalidate must not reuse cached inventory");
          assert.equal(again.status, "installed");
          if (again.status === "installed") assert.ok(sameFingerprint(again.fingerprint, found.fingerprint));
        }
        const gone = recorder(() => ({ status: "unknown", reason: "unavailable" }));
        assert.notEqual((await adapter.revalidate(found.fingerprint, gone.probe)).status, "installed");
      } finally { await data.cleanup?.(); }
    });

    it("uncertain evidence stays manual and argv plans depend only on the verified fingerprint", { skip: reportOnly && "report-only adapter" }, async () => {
      const data = await fixture();
      try {
        const batch = ok(await adapter.inspectCurrent(installed, recorder(data.respond).probe));
        const plans = new Map<string, unknown[]>();
        for (const command of matching) {
          for (const evidence of detectAll(adapter, command)) {
            const inspection = batch.inspections.find((item) => item.status === "installed" && item.fingerprint.normalizedName === evidence.normalizedName);
            if (inspection?.status !== "installed") continue;
            const bound = { ...evidence, identity: { manager: adapter.id, scope: batch.scope, normalizedName: evidence.normalizedName } };
            for (const risky of [
              { ...bound, manualOnly: true }, { ...bound, uncertainty: ["execution"] as const }, { ...bound, identity: null },
              { ...bound, command: { ...bound.command, context: { ...bound.command.context, sudo: true } } },
            ]) assert.notEqual(planRemoval(adapter, risky, inspection).kind, "argv", command);
            const plan = planRemoval(adapter, bound, inspection);
            if (!adapter.createExecutor) {
              // Check the adapter itself, not just the shared gate, which may short-circuit first.
              assert.notEqual(adapter.plan(bound, inspection).kind, "argv", "a manual-only adapter returned a runnable plan");
            }
            if (plan.kind !== "argv") continue;
            assert.equal(plan.executable, inspection.fingerprint.executable);
            assert.ok(plan.args.every((arg) => !arg.includes(cwd) && !arg.includes(command)), "plan contains transcript text");
            plans.set(evidence.normalizedName, [...plans.get(evidence.normalizedName) ?? [], plan]);
          }
        }
        for (const [name, list] of plans) assert.ok(list.every((plan) => JSON.stringify(plan) === JSON.stringify(list[0])), name);
      } finally { await data.cleanup?.(); }
    });
  });
}
