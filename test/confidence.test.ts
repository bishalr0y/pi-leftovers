import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcile, type ReconcileOptions } from "../src/confidence.ts";
import type { InstallEvidence, InstalledInspection, InstallIdentity, Inspection } from "../src/contracts.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const timestamp = 1_740_000_000_000;
const now = () => timestamp + 3 * day;
const a = { manager: "npm", scope: "/fixture/a", normalizedName: "@scope/pkg" };
const b = { ...a, scope: "/fixture/b" };

function attempt(id: InstallIdentity = a, time = timestamp, sessionId = "session-a", requestedVersion?: string): InstallEvidence {
  return {
    manager: id.manager, identity: id, requestedName: id.normalizedName, normalizedName: id.normalizedName,
    requestedVersion, uncertainty: [], manualOnly: false,
    command: {
      call: {
        timestamp: time, sessionId, sessionPath: `/fixture/${sessionId}.jsonl`, callId: `call-${time}`, cwd: "/unrelated/project",
        command: "npm i -g @scope/pkg", result: { isError: false, exitCode: null },
      },
      argv: ["npm", "i", "-g", id.normalizedName], uncertainty: [],
      context: { cwd: "/unrelated/project", virtualEnv: null, sudo: false, scopeOverrides: {} },
    },
  };
}

function present(id: InstallIdentity = a, observed: number | null = timestamp, version: string | null = "1.2.3"): InstalledInspection {
  return {
    status: "installed", installedAt: observed,
    fingerprint: { ...id, executable: "/fixture/bin/npm", location: `${id.scope}/lib/node_modules/${id.normalizedName}`, version },
  };
}

const one = (evidence: InstallEvidence, inspections: Inspection[], options: Partial<ReconcileOptions> = {}) =>
  reconcile({ evidence: [evidence], inspections, now, ...options })[0];

test("uses exact confidence boundaries and explains weak mtime evidence", () => {
  const cases = [
    [-1, "probably-yours", /predates/], [0, "high", /within 30 minutes/], [30 * minute, "high", /within 30 minutes/],
    [30 * minute + 1, "medium", /no more than 24 hours/], [day, "medium", /no more than 24 hours/],
    [day + 1, "probably-yours", /may have been reinstalled/], [null, "medium", /reliable install or command time is unavailable/],
  ] as const;
  for (const [delta, confidence, reason] of cases) {
    const observed = delta === null ? null : timestamp + delta;
    const row = one(attempt(), [present(a, observed)]);
    assert.equal(row.confidence, confidence, String(delta));
    assert.match(row.reason, reason);
    assert.match(row.reason, /mtime is a weak signal, not proof of ownership/);
    assert.equal(row.visibility, confidence === "probably-yours" ? "probably-yours" : "visible");
    assert.equal(row.removal.eligible, true); // temporal confidence alone does not approve a plan
    assert.equal(one(attempt(), [present(a, observed)], { all: true }).visibility, "visible");
  }
});

test("uses the injected clock once and treats future or invalid times conservatively", () => {
  let calls = 0;
  const row = one(attempt(), [present(a, now() + 1)], { now() { calls++; return now(); } });
  assert.equal(calls, 1);
  assert.equal(row.confidence, "medium");
  const future = one(attempt(a, now() + 1), [present()]);
  assert.equal(future.confidence, "medium");
  assert.match(future.removal.reasons.join(" "), /command time is not reliable/);
  assert.equal(future.removal.eligible, false);
});

test("attributes to the closest preceding call across sessions and sorts attributed dates newest first", () => {
  const old = attempt(a, timestamp - 20 * minute, "first", "1.0.0");
  const closest = attempt(a, timestamp - 2 * minute, "second", "1.2.3");
  const after = attempt(a, timestamp + 1, "first", "2.0.0");
  const other = attempt(b, timestamp - minute, "second");
  const rows = reconcile({ evidence: [after, closest, old, other], inspections: [present(), present(b)], now });
  assert.deepEqual(rows.map(({ identity, evidenceCount }) => [identity?.scope, evidenceCount]), [[b.scope, 1], [a.scope, 3]]);
  assert.equal(rows[1].evidence, closest);
  assert.equal(rows[1].confidence, "high");
  assert.equal(rows[1].removal.eligible, true);
  assert.equal(one(after, [present()], { evidence: [after, old], inspections: [present(a, timestamp - 30 * minute)] }).evidence, after);

  const tieA = attempt(a, timestamp, "aaa");
  const tieB = attempt(a, timestamp, "bbb");
  for (const same of [[tieA, tieB], [tieB, tieA]]) {
    const [row] = reconcile({ evidence: same, inspections: [present(a, null)], now });
    assert.equal(row.evidence, tieA);
    assert.equal(row.evidenceCount, 2);
  }
});

test("distinguishes Gone from failed, missing, and conflicting inventory", () => {
  const gone = one(attempt(), [{ status: "absent", identity: a }]);
  assert.equal(gone.confidence, "gone");
  assert.equal(gone.visibility, "gone");
  assert.match(gone.reason, /no longer installed in this scope/);
  assert.equal(gone.removal.eligible, false);
  const cases: [Inspection[], RegExp][] = [
    [[], /No inventory result for this manager/], [[present(b)], /No inventory result/],
    [[{ status: "unknown", identity: a, reason: "npm unavailable" }], /Current inventory is unknown: npm unavailable/],
    [[present(), { status: "absent", identity: a }], /conflicting results/],
    [[present(), present(a, timestamp, "4.0.0")], /conflicting results/],
  ];
  for (const [inventory, explanation] of cases) {
    const row = one(attempt(), inventory);
    assert.equal(row.confidence, "unknown");
    assert.equal(row.visibility, "visible");
    assert.equal(row.removal.eligible, false);
    assert.match(row.reason, explanation);
  }
  assert.equal(one(attempt(), [present(), present()]).confidence, "high");
});

test("does not mistake temporal proximity for eligibility when identity, version, or execution is uncertain", () => {
  const item = attempt();
  for (const [evidence, explanation] of [
    [{ ...item, identity: null }, /scope could not be verified/],
    [{ ...item, identity: { ...a, normalizedName: "another" } }, /conflicts with its assigned identity/],
    [{ ...item, uncertainty: ["expansion"] }, /scope could not be verified/],
    [attempt(a, timestamp, "session", "2.0.0"), /requested version or selector does not match/],
    [attempt(a, timestamp, "session", "latest"), /requested version or selector does not match/],
  ] as [InstallEvidence, RegExp][]) {
    const row = one(evidence, [present()]);
    assert.equal(row.confidence, "unknown");
    assert.match(row.reason, explanation);
    assert.equal(row.removal.eligible, false);
  }
  assert.equal(one(attempt(a, timestamp, "session", "v1.2.3"), [present()]).confidence, "high");
  const conflict = one(attempt(a, timestamp, "session", "1.2.3"), [present()], {
    evidence: [attempt(a, timestamp, "session", "2.0.0"), attempt(a, timestamp, "session", "1.2.3")],
  });
  assert.match(conflict.reason, /conflicting requested versions/);
  assert.equal(conflict.removal.eligible, false);

  const risky = { ...item, command: { ...item.command, uncertainty: ["execution"] as const,
    context: { ...item.command.context, sudo: true } } };
  const ambiguous = one(risky, [present()]);
  assert.equal(ambiguous.confidence, "unknown");
  assert.match(ambiguous.reason, /Installed now/);
  assert.equal(ambiguous.removal.eligible, false);
  assert.match(ambiguous.removal.reasons.join(" "), /sudo.*control flow/);
});

test("keeps are scoped and sticky, while a newer observed install remains a separate eligible candidate", () => {
  const freshTime = timestamp + 2 * day;
  const items = [attempt(a), attempt(b), attempt(b, freshTime, "reinstall")];
  const rows = reconcile({ evidence: items, inspections: [present(a), present(b, freshTime, "3.0.0")], kept: [a], now });
  assert.deepEqual(rows.map(({ identity, visibility, removal, confidence }) => [identity?.scope, visibility, removal.eligible, confidence]),
    [[b.scope, "visible", true, "high"], [a.scope, "kept", false, "high"]]);
  assert.equal(rows[0].evidence.command.call.sessionId, "reinstall");
  assert.equal(rows[0].evidenceCount, 2);
  assert.equal(one(attempt(a, freshTime), [present(a, freshTime, "3.0.0")], { kept: [a], all: true }).visibility, "kept");
});
