import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance, type ConformanceFixture } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import { aptProbeDefinitions, createAptAdapter, detectApt, parseDpkgListing } from "../src/managers/apt.ts";
import { parseShellCall } from "../src/split.ts";

const executable = "/fixture/usr/bin/dpkg-query";
const executableStamp = "a".repeat(64);
const fixtures = new URL("./fixtures/apt/2.6.1/", import.meta.url);

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c",
    timestamp: Date.now() - 60_000, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectApt).map((item) => scope
    ? { ...item, identity: { manager: "apt", scope, normalizedName: item.normalizedName } } : item);
}

function probe(stdout: string): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return { calls, async run(request) {
    calls.push(request);
    return request.id === "apt.list" && request.parameters.length === 0
      ? { status: "ok", executable, executableStamp, stdout } : { status: "unknown", reason: "unsafe" };
  } };
}

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-leftovers-apt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "info"), { recursive: true });
  return dir;
}

async function conformanceFixture(): Promise<ConformanceFixture> {
  const stdout = await readFile(new URL("list.txt", fixtures), "utf8");
  return { respond(request): ProbeResult {
    return request.id === "apt.list" && request.parameters.length === 0
      ? { status: "ok", executable, executableStamp, stdout } : { status: "unknown", reason: "unsafe" };
  } };
}

adapterConformance({
  adapter: createAptAdapter({ dbRoot: "/fixture/var/lib/dpkg", runtime: async () => ({ trustedRoots: ["/fixture/usr"], binDirectories: ["/fixture/usr/bin"] }) }),
  installed: ["fx-a", "fx-multi:amd64"],
  matching: ["apt install fx-a", "sudo apt-get install -y fx-a fx-multi:amd64", "apt install fx-a=1.2.3-1"],
  rejected: ["apt remove fx-a", "apt install ./fx.deb", "apt install fx-a/unstable", "apt install 'bad name'", "apt install $(id)",
    "apt install --simulate fx-a", "apt install --bogus fx-a", "echo apt install fx-a"],
  fixture: conformanceFixture,
});

test("detects apt and apt-get installs, versions, architectures and multiple packages as manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedVersion, manualOnly }) =>
    [normalizedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows("apt install fx-a"), [["fx-a", undefined, true]]);
  assert.deepEqual(rows("sudo apt-get install -y fx-a=1.2.3-1 fx-multi:arm64"), [
    ["fx-a", "1.2.3-1", true], ["fx-multi:arm64", undefined, true],
  ]);
  assert.deepEqual(rows("apt install -o Dpkg::Options::=--force-confold fx-a"), [["fx-a", undefined, true]]);
  for (const command of ["apt install ./x.deb", "apt install ppa/name", "apt install pkg_1.0.deb", "apt install --simulate fx-a",
    "apt install -- 'fx-a;rm'", "apt-get download fx-a", "apt install $PACKAGE"]) assert.deepEqual(rows(command), [], command);
});

test("a complete local listing distinguishes installed, residual config, absent and architecture ambiguity", async (t) => {
  const dbRoot = await temp(t);
  const stdout = await readFile(new URL("list.txt", fixtures), "utf8");
  const installedAt = new Date(Date.now() - 120_000);
  await writeFile(join(dbRoot, "info", "fx-a.list"), "/usr/bin/fx-a\n");
  await utimes(join(dbRoot, "info", "fx-a.list"), installedAt, installedAt);
  await writeFile(join(dbRoot, "info", "fx-multi:amd64.list"), "/usr/bin/fx-multi\n");
  const apt = createAptAdapter({ dbRoot });
  const p = probe(stdout);
  const result = await apt.inspectCurrent(["fx-a", "fx-old", "missing", "fx-multi", "fx-multi:amd64"], p);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(p.calls.length, 1, "all names must use one complete dpkg query");
  const [present, residual, missing, ambiguous, qualified] = result.inspections;
  assert.ok(present.status === "installed" && present.fingerprint.version === "1.2.3-1");
  if (present.status === "installed") {
    assert.ok(Math.abs((present.installedAt ?? 0) - installedAt.getTime()) < 2_000);
    assert.equal(present.fingerprint.immutableId, "fx-a:amd64=1.2.3-1");
  }
  assert.equal(residual.status, "absent", "rc means removed with residual config, not installed");
  assert.equal(missing.status, "absent");
  assert.equal(ambiguous.status, "unknown", "an unqualified multi-arch name is ambiguous");
  assert.equal(qualified.status, "installed");
  assert.ok(parseDpkgListing(stdout));
  assert.equal(parseDpkgListing("fx-a\tii\t1.0\tamd64\n"), undefined, "malformed status fails closed");
});

test("guidance is validated and copyable, but apt can never produce an argv plan or executor", async (t) => {
  const dbRoot = await temp(t);
  const stdout = await readFile(new URL("list.txt", fixtures), "utf8");
  await writeFile(join(dbRoot, "info", "fx-a.list"), "");
  const apt = createAptAdapter({ dbRoot });
  assert.equal(apt.createExecutor, undefined);
  const result = await apt.inspectCurrent(["fx-a"], probe(stdout));
  assert.equal(result.status, "ok");
  if (result.status !== "ok" || result.inspections[0].status !== "installed") return;
  const inspection = result.inspections[0];
  for (const command of ["apt install fx-a", "sudo apt-get install fx-a", "apt install --allow-unauthenticated fx-a"]) {
    const [item] = evidence(command, dbRoot);
    assert.deepEqual(planRemoval(apt, item, inspection), { kind: "manual", reason: "Evidence requires manual review" });
    const plan = apt.plan(item, inspection);
    assert.equal(plan.kind, "manual");
    if (plan.kind === "manual") {
      assert.equal(plan.reason, "APT removal requires an explicit sudo command after dependency review.");
      assert.equal(plan.displayCommand, "sudo apt remove -- fx-a");
    }
  }
  const forged = { ...evidence("apt install fx-a", dbRoot)[0], normalizedName: "fx-other",
    identity: { manager: "apt", scope: dbRoot, normalizedName: "fx-other" } };
  const plan = apt.plan(forged, inspection);
  assert.equal(plan.kind, "manual");
  if (plan.kind === "manual") assert.equal(plan.displayCommand, undefined);
});

test("probe argv is fixed and no package name from history is passed to dpkg-query", () => {
  const [definition] = aptProbeDefinitions();
  assert.deepEqual(definition.args([]), ["-W", "-f=${binary:Package}\t${db:Status-Abbrev}\t${Version}\t${Architecture}\\n"]);
  assert.equal(definition.args(["fx-a"]), undefined);
});
