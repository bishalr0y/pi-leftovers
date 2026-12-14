import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import { brewUninstallArgs, createBrewAdapter, detectBrew, parseBrewName } from "../src/managers/brew.ts";
import { scanLeftovers } from "../src/list.ts";
import { reviewLeftovers } from "../src/review.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const executable = "/fixture/brew-prefix/bin/brew";
const executableStamp = "b".repeat(64);
const fixtures = new URL("./fixtures/brew/7.0.21/", import.meta.url);

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c",
    timestamp: Date.now() - 60_000, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectBrew).map((item) =>
    scope ? { ...item, identity: { manager: "brew", scope, normalizedName: item.normalizedName } } : item);
}

function replies(prefix: string): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return {
    calls,
    async run(request) {
      calls.push(request);
      return request.id === "brew.prefix" && request.parameters.length === 0
        ? { status: "ok", executable, executableStamp, stdout: `${prefix}\n` }
        : { status: "unknown", reason: "unsafe" };
    },
  };
}

async function formulaReceipt(name: string, extras: Record<string, unknown> = {}) {
  const base = JSON.parse(await readFile(new URL("formula-receipt.json", fixtures), "utf8")) as Record<string, unknown>;
  const source = { ...(base.source as Record<string, unknown>), path: `/fixture/brew-prefix/Library/Taps/homebrew/homebrew-core/Formula/${name}.rb` };
  return { ...base, ...extras, source: extras.source ?? source };
}

async function installFormula(prefix: string, name: string, version: string, extras: Record<string, unknown> = {}) {
  const keg = join(prefix, "Cellar", name, version);
  await mkdir(keg, { recursive: true });
  await writeFile(join(keg, "INSTALL_RECEIPT.json"), JSON.stringify(await formulaReceipt(name, extras)));
}

async function installCask(prefix: string, name: string, version: string) {
  const room = join(prefix, "Caskroom", name);
  await mkdir(join(room, version), { recursive: true });
  await mkdir(join(room, ".metadata"), { recursive: true });
  await writeFile(join(room, ".metadata", "INSTALL_RECEIPT.json"), await readFile(new URL("cask-receipt.json", fixtures)));
}

async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-brew-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

let conformancePrefix = "/fixture/brew-conformance-unset";
adapterConformance({
  adapter: createBrewAdapter({ prefix: () => ({ prefix: conformancePrefix }) }),
  installed: ["formula/fx-a", "formula/fx-b"],
  matching: ["brew install fx-a", "brew install --formula --quiet fx-a", "brew install --overwrite fx-b", "brew install --cask fx-cask"],
  rejected: [
    "brew upgrade fx-a", "brew uninstall fx-a", "brew install --dry-run fx-a", "brew install --only-dependencies fx-a",
    "brew install ./fx-a", "brew install 'a;b'", "brew install $(id)", "echo brew install fx-a", "brew bundle",
    "brew install --interactive fx-a",
  ],
  async fixture() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-brew-conformance-")));
    conformancePrefix = dir;
    await installFormula(dir, "fx-a", "1.2.3");
    await installFormula(dir, "fx-b", "2.0.0");
    return {
      respond: (request): ProbeResult => request.id === "brew.prefix" && request.parameters.length === 0
        ? { status: "ok", executable, executableStamp, stdout: `${dir}\n` } : { status: "unknown", reason: "unsafe" },
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  },
});

test("a batch pipeline needs an exact Homebrew result and live receipt within the call", async (t) => {
  const base = await temp(t);
  const prefix = join(base, "brew");
  const stamp = Date.now() - 60_000;
  await installFormula(prefix, "sl", "5.02", { time: (stamp + 10_000) / 1000 });
  const adapter = createBrewAdapter({ prefix: () => ({ prefix }), runtime: async () => ({ trustedRoots: [base], binDirectories: [base] }) });
  const command = "npm install -g cowsay 2>&1 | tail -1; brew install sl 2>&1 | tail -1; go install example.org/hey@latest 2>&1 | tail -1; pip3 install --user foo 2>&1 | grep -i installed";
  const output = `added 41 packages in 2s\n🍺  ${prefix}/Cellar/sl/5.02: 7 files, 41.6KB\n`;
  await mkdir(join(base, "sessions"));
  for (const [cmd, text, duration, allowed] of [
    [command, output, 27000, true], [command, output, 5000, false], [command, "", 27000, false],
    [command, output.replace("5.02", "5.01"), 27000, false], [command, output.replace(prefix, "/other"), 27000, false],
    [command.replace("brew", "sudo brew"), output, 27000, false], [command.replace("; brew", " || brew"), output, 27000, false],
    [command + "; echo spoof", output, 27000, false],
  ] as const) {
    const rows = [{ type: "session", id: "s", version: 3, cwd: base },
      { type: "message", message: { role: "assistant", timestamp: stamp, content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command: cmd } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "c", toolName: "bash", timestamp: stamp + duration, isError: false, content: [{ type: "text", text }] } }];
    await writeFile(join(base, "sessions", "test.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const options = { agentDir: base, registry: [adapter], createProbe: () => replies(prefix) };
    await scanLeftovers(options);
    const report = await scanLeftovers(options);
    assert.equal(report.cacheHits, 1);
    assert.equal(report.candidates[0].removal.eligible, allowed);
    const prompts: string[][] = [];
    await reviewLeftovers(report, { async select(_title, choices) { prompts.push(choices); return undefined; }, notify() {} },
      { state: createDecisionStore({ agentDir: base }), registry: [adapter] }, { overview: true });
    assert.equal(prompts[0].includes("Remove"), allowed);
  }
});

test("detects brew install of formulae and casks; custom prefixes, HEAD and sudo stay manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, manualOnly }) =>
    [normalizedName, requestedName, manualOnly]);
  assert.deepEqual(rows("brew install wget jq"), [["formula/wget", "wget", false], ["formula/jq", "jq", false]]);
  assert.deepEqual(rows("brew install --formula openssl@3"), [["formula/openssl@3", "openssl@3", false]]);
  assert.deepEqual(rows("brew install --cask docker"), [["cask/docker", "docker", true]]);
  assert.deepEqual(rows("brew install user/tap/tool"), [["formula/user/tap/tool", "user/tap/tool", false]]);
  assert.deepEqual(parseBrewName("formula/openssl@3"), { kind: "formula", token: "openssl@3", leaf: "openssl@3" });
  for (const risky of [
    "brew install --HEAD wget", "brew install --appdir /Applications wget", "HOMEBREW_PREFIX=/opt/other brew install wget",
    "sudo brew install wget", "false && brew install wget; true",
  ]) assert.equal(rows(risky)[0]?.[2], true, risky);
  for (const ignored of ["brew install", "brew install --cask --formula wget", "brew install --git https://example.invalid wget"]) {
    assert.deepEqual(rows(ignored), [], ignored);
  }
});

test("formula vs cask of the same token are distinct identities; casks never get a runnable plan", async (t) => {
  const prefix = await temp(t);
  await installFormula(prefix, "fx-tool", "1.0.0");
  await installCask(prefix, "fx-tool", "1.0.0");
  const brew = createBrewAdapter({ prefix: () => ({ prefix }) });
  const result = await brew.inspectCurrent(["formula/fx-tool", "cask/fx-tool", "formula/absent"], replies(prefix));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [formula, cask, absent] = result.inspections;
  assert.equal(formula.status, "installed");
  assert.equal(cask.status, "installed");
  assert.equal(absent.status, "absent");
  if (formula.status !== "installed" || cask.status !== "installed") return;
  assert.equal(formula.fingerprint.location, join(prefix, "Cellar", "fx-tool", "1.0.0"));
  assert.equal(cask.fingerprint.location, join(prefix, "Caskroom", "fx-tool"));
  assert.equal(formula.installedAt, 1_700_000_000_000);
  assert.deepEqual(planRemoval(brew, evidence("brew install fx-tool", prefix)[0], formula),
    { kind: "argv", executable, args: brewUninstallArgs("formula", "fx-tool") });
  const caskPlan = planRemoval(brew, evidence("brew install --cask fx-tool", prefix)[0], cask);
  assert.equal(caskPlan.kind, "manual");
  assert.equal(brew.plan(evidence("brew install --cask fx-tool", prefix)[0], cask).kind, "manual");
});

test("multiple kegs, missing receipts, dependents and non-core taps are unknown or manual, never forced", async (t) => {
  const prefix = await temp(t);
  await installFormula(prefix, "fx-a", "1.0.0");
  await mkdir(join(prefix, "Cellar", "fx-a", "1.0.1"), { recursive: true });
  await mkdir(join(prefix, "Cellar", "fx-gone", "1.0.0"), { recursive: true });
  await installFormula(prefix, "fx-lib", "1.0.0");
  await installFormula(prefix, "fx-app", "1.0.0", {
    runtime_dependencies: [{ full_name: "fx-lib", version: "1.0.0", declared_directly: true }],
  });
  await installFormula(prefix, "fx-tap", "1.0.0", { source: { spec: "stable", tap: "user/tap", path: "/fixture/x.rb", versions: { stable: "1.0.0" } } });
  const brew = createBrewAdapter({ prefix: () => ({ prefix }) });
  const result = await brew.inspectCurrent(
    ["formula/fx-a", "formula/fx-gone", "formula/fx-lib", "formula/fx-app", "formula/fx-tap"], replies(prefix));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [multi, missing, lib, app, tapped] = result.inspections;
  assert.equal(multi.status, "unknown");
  assert.equal(missing.status, "unknown");
  assert.equal(lib.status, "installed");
  assert.equal(app.status, "installed");
  assert.equal(tapped.status, "installed");
  if (lib.status !== "installed" || app.status !== "installed" || tapped.status !== "installed") return;
  assert.equal(planRemoval(brew, evidence("brew install fx-lib", prefix)[0], lib).kind, "manual");
  assert.deepEqual(planRemoval(brew, evidence("brew install fx-app", prefix)[0], app),
    { kind: "argv", executable, args: brewUninstallArgs("formula", "fx-app") });
  assert.equal(planRemoval(brew, evidence("brew install fx-tap", prefix)[0], tapped).kind, "manual");
  assert.ok(!brewUninstallArgs("formula", "fx-app").includes("--force"));
  assert.ok(!brewUninstallArgs("formula", "fx-app").includes("--zap"));
  assert.ok(!brewUninstallArgs("cask", "fx-tool").includes("--zap"));
});

test("TUI removal runs the pinned fake brew once for one formula; casks, sudo and force stay blocked", async (t) => {
  const base = await temp(t);
  const prefix = join(base, "brew prefix");
  const other = join(base, "other-prefix");
  const log = join(base, "invocation.log");
  const installedAt = Math.floor((Date.now() - 15_000) / 1000);
  await installFormula(prefix, "fx-a", "1.2.3", { time: installedAt });
  await installFormula(prefix, "fx-keep", "1.0.0", { time: installedAt });
  await installFormula(other, "fx-a", "1.2.3");
  await mkdir(join(prefix, "bin"), { recursive: true });
  await writeFile(join(prefix, "bin", "brew"), `#!/bin/sh
case "$*" in
  "--prefix") printf '%s\\n' '${prefix}'; exit 0;;
  "uninstall --formula --quiet -- fx-a")
    printf '%s\\n' "$@" > '${log}'
    /bin/rm -r '${join(prefix, "Cellar", "fx-a")}'
    exit 0;;
esac
printf 'unexpected %s\\n' "$*" >&2
exit 5
`, { mode: 0o755 });
  const runtime = async () => ({ trustedRoots: [prefix], binDirectories: [join(prefix, "bin")], extraEnv: { HOMEBREW_NO_AUTO_UPDATE: "1" } });
  const brew = createBrewAdapter({ prefix: () => ({ prefix }), runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: brew.probeDefinitions() });
  const result = await brew.inspectCurrent(["formula/fx-a", "formula/fx-keep"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  await mkdir(join(base, "agent"));
  const state = createDecisionStore({ agentDir: join(base, "agent") });
  const executor = await brew.createExecutor!(inspection.fingerprint, state);
  assert.ok(executor);
  for (const command of ["sudo brew install fx-a", "brew install --cask fx-a", "HOMEBREW_PREFIX=/x brew install fx-a"]) {
    const [item] = evidence(command, prefix);
    assert.equal((await executor.prepare({ mode: "tui", evidence: item, inspection })).status, "blocked", command);
  }
  const [item] = evidence("brew install fx-a", prefix);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.equal(prepared.proposal.plan.kind, "argv");
  if (prepared.proposal.plan.kind !== "argv") return;
  assert.deepEqual(prepared.proposal.plan.args, brewUninstallArgs("formula", "fx-a"));
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }),
    { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), prepared.proposal.plan.args);
  await assert.rejects(readFile(join(prefix, "Cellar", "fx-a", "1.2.3", "INSTALL_RECEIPT.json")), { code: "ENOENT" });
  await readFile(join(prefix, "Cellar", "fx-keep", "1.0.0", "INSTALL_RECEIPT.json"));
  await readFile(join(other, "Cellar", "fx-a", "1.2.3", "INSTALL_RECEIPT.json"));
});
