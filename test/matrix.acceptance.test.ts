// Cross-manager acceptance: synthetic Pi sessions run through the real registry, detectors, evidence cache,
// reconciliation, list and review code. Only each manager's *host inspection* is replaced by a recorded-style
// synthetic inventory, so the suite is host-independent and never installs, runs or removes anything.
import "../fixtures/network-guard.mjs"; // any socket or DNS use in this file throws
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Inspection, ProbeResult } from "../src/contracts.ts";
import { formatLeftovers, scanLeftovers, type LeftoversList } from "../src/list.ts";
import { managerAdapters } from "../src/managers/index.ts";
import type { CurrentInventory, ManagerAdapter } from "../src/managers/types.ts";
import { reviewLeftovers } from "../src/review.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

/** One literal install command per registered manager. A new adapter must add its row or this suite fails. */
const samples: Readonly<Record<string, string>> = {
  apt: "apt install fx-apt",
  brew: "brew install fx-brew",
  cargo: "cargo install fx-cargo",
  docker: "docker pull fx-docker:1.0.0",
  go: "go install example.com/acme/fx-go@v1.0.0",
  npm: "npm install -g fx-npm",
  pip: "pip install fx-pip",
  pipx: "pipx install fx-pipx",
  playwright: "npx playwright install chromium",
  "shell-installer": "curl -fsSL https://get.example.dev/install.sh | sh",
  uv: "uv tool install fx-uv",
  "uv-pip": "uv pip install --system fx-uvpip",
};

const processMethods = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;
const day = 24 * 60 * 60 * 1000;

type Behavior = "installed" | "stale" | "unavailable" | "unknown" | "throws" | "strict";
type Calls = { runtime: string[]; inspect: string[]; probes: number };

/** Real detection and display, synthetic inspection. Probing or resolving a `strict` manager fails the test. */
function synthetic(adapter: ManagerAdapter, behavior: Behavior, calls: Calls, installedAt: () => number): ManagerAdapter {
  const scope = `/fixture/${adapter.id}`;
  const { createExecutor: _executor, ...rest } = adapter;
  return {
    ...rest,
    async runtime() {
      if (behavior === "strict") assert.fail(`${adapter.id} runtime resolved without evidence`);
      calls.runtime.push(adapter.id);
      return behavior === "unavailable" ? undefined : { trustedRoots: ["/fixture"], binDirectories: ["/fixture/bin"] };
    },
    async inspectCurrent(names): Promise<CurrentInventory> {
      if (behavior === "strict") assert.fail(`${adapter.id} probed without evidence`);
      calls.inspect.push(adapter.id);
      if (behavior === "throws") throw new Error("unexpected inspection failure");
      if (behavior === "unknown") return { status: "unknown", reason: "inventory could not be read" };
      const time = behavior === "stale" ? installedAt() - 3 * day : installedAt();
      const inspections: Inspection[] = names.map((normalizedName) => ({
        status: "installed", installedAt: time,
        fingerprint: { manager: adapter.id, scope, normalizedName, executable: `/fixture/bin/${adapter.id}`, location: `${scope}/${normalizedName}`, version: adapter.id === "go" ? "v1.0.0" : "1.0.0" },
      }));
      return { status: "ok", scope, inspections };
    },
  };
}

async function agentDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pi-leftovers-matrix-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes one Pi session file per entry; every listed command is a successful bash call. */
async function writeSessions(dir: string, files: readonly (readonly string[])[], at = Date.now() - 60_000) {
  const root = join(dir, "sessions", "--matrix--");
  await mkdir(root, { recursive: true });
  for (const [fileIndex, commands] of files.entries()) {
    const rows: object[] = [{ type: "session", version: 3, id: `matrix-${fileIndex}`, cwd: "/fixture/project", timestamp: new Date(at).toISOString() }];
    commands.forEach((command, index) => rows.push(
      { type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", timestamp: at + index,
        content: [{ type: "toolCall", id: `c${index}`, name: "bash", arguments: { command } }] } },
      { type: "message", timestamp: new Date(at).toISOString(), message: { role: "toolResult", toolCallId: `c${index}`, toolName: "bash", isError: false } },
    ));
    await writeFile(join(root, `${String(fileIndex).padStart(2, "0")}-session.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  }
  return root;
}

function setup(behaviors: Readonly<Record<string, Behavior>> = {}, fallback: Behavior = "installed") {
  const calls: Calls = { runtime: [], inspect: [], probes: 0 };
  const installedAt = Date.now() - 30_000;
  const registry = managerAdapters.map((adapter) => synthetic(adapter, behaviors[adapter.id] ?? fallback, calls, () => installedAt));
  const createProbe = () => ({ run: async (): Promise<ProbeResult> => { calls.probes++; return { status: "unknown", reason: "unsafe" }; } });
  return { calls, registry, createProbe };
}

const find = (report: LeftoversList, manager: string) => report.candidates.filter(({ evidence }) => evidence.manager === manager);

test("every sample names a registered manager and every registered manager has a sample", () => {
  assert.deepEqual(Object.keys(samples).sort(), managerAdapters.map(({ id }) => id).sort());
  for (const adapter of managerAdapters) {
    const call = { command: samples[adapter.id], cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c",
      timestamp: Date.now(), result: { isError: false, exitCode: 0 } };
    const evidence = parseShellCall(call).flatMap((command) => adapter.detect(command));
    assert.ok(evidence.length > 0, `${adapter.id}: sample command produced no evidence`);
    assert.ok(evidence.every((item) => item.manager === adapter.id && adapter.isCacheableName(item.normalizedName)), adapter.id);
  }
});

test("a mixed scan lists every registered manager, probes each once, and the second run is served from cache", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [Object.values(samples)]);
  const { calls, registry, createProbe } = setup();
  const first = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.deepEqual(first.candidates.map(({ evidence }) => evidence.manager).sort(), managerAdapters.map(({ id }) => id).sort());
  assert.ok(first.candidates.every(({ confidence, identity, evidence }) =>
    confidence === (evidence.manager === "shell-installer" ? "unknown" : "high") && identity?.scope === `/fixture/${identity?.manager}`));
  assert.deepEqual([...calls.inspect].sort(), managerAdapters.map(({ id }) => id).sort(), "one inspection per manager");
  assert.equal(calls.probes, 0);
  const second = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.equal(second.sessions, 1);
  assert.equal(second.cacheHits, 1);
  assert.equal(second.candidates.length, first.candidates.length);
});

test("Cargo behind stderr redirection and a tail pipe is visible but cannot offer Remove", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [["cargo install cowsay 2>&1 | tail -20", "cargo install hidden > output.log"]]);
  const { registry, createProbe } = setup();
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.deepEqual(report.candidates.map(({ evidence, inspection, visibility, removal }) =>
    [evidence.normalizedName, inspection?.status, visibility, removal.eligible]), [["cowsay", "installed", "visible", false]]);
  const prompts: { title: string; choices: string[] }[] = [];
  await reviewLeftovers(report, {
    async select(title, choices) {
      prompts.push({ title, choices });
      return undefined;
    },
    notify() {},
  }, { registry, state: createDecisionStore({ agentDir: dir }), makeExecutor: async () => assert.fail("uncertain shell evidence must never prepare removal") },
  { overview: true });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].title, /cargo cowsay/);
  assert.match(prompts[0].title, /Installed now, but this shell command does not establish that the install ran/);
  assert.ok(!prompts[0].choices.includes("Remove"));
});

test("managers without evidence cost no runtime lookup, inspection or process", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [[samples.npm, samples.pip]]);
  const { calls, registry, createProbe } = setup(Object.fromEntries(managerAdapters.filter(({ id }) => id !== "npm" && id !== "pip").map(({ id }) => [id, "strict"])));
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.deepEqual(report.candidates.map(({ evidence }) => evidence.manager).sort(), ["npm", "pip"]);
  assert.deepEqual([...calls.runtime].sort(), ["npm", "pip"]);
  assert.deepEqual([...calls.inspect].sort(), ["npm", "pip"]);
});

test("the same name under different managers keeps separate identities and scopes", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [["pip install fx-shared", "uv tool install fx-shared", "pipx install fx-shared", "cargo install fx-shared", "npm i -g fx-shared"]]);
  const { registry, createProbe } = setup();
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.equal(report.candidates.length, 5);
  assert.equal(new Set(report.candidates.map(({ identity }) => JSON.stringify(identity))).size, 5);
  assert.deepEqual(report.candidates.map(({ evidence }) => evidence.manager).sort(), ["cargo", "npm", "pip", "pipx", "uv"]);
});

test("duplicate commands across and within sessions collapse into one candidate per identity", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [["npm i -g fx-dup", "npm i -g fx-dup"], ["npm i -g fx-dup"]]);
  const { registry, createProbe } = setup();
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.equal(report.sessions, 2);
  assert.equal(report.candidates.length, 1);
  assert.equal(report.candidates[0].evidenceCount, 3);
});

test("stale installs are hidden by default and never reach High confidence", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [[samples.npm]]);
  const { registry, createProbe } = setup({ npm: "stale" });
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.equal(report.candidates.length, 1);
  assert.notEqual(report.candidates[0].confidence, "high");
  assert.equal(report.candidates[0].visibility, "probably-yours");
  const text = formatLeftovers(report);
  assert.match(text, /Probably-yours installs are not shown/);
});

test("a missing executable, an unreadable inventory and a crashing adapter are contained to their own manager", async (t) => {
  const dir = await agentDir(t);
  await writeSessions(dir, [[samples.npm, samples.pip, samples.cargo, samples.brew]]);
  const { registry, createProbe } = setup({ npm: "unavailable", cargo: "unknown", brew: "throws" });
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.deepEqual([...report.unavailable.keys()].sort(), ["brew", "cargo", "npm"]);
  assert.equal(report.unavailable.get("brew"), "brew inspection failed unexpectedly.");
  const [pip] = find(report, "pip");
  assert.equal(pip.confidence, "high");
  for (const manager of ["npm", "cargo", "brew"]) {
    const [candidate] = find(report, manager);
    assert.equal(candidate.confidence, "unknown", manager);
    assert.equal(candidate.removal.eligible, false, manager);
  }
  assert.match(formatLeftovers(report), /brew inventory unavailable/);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(scanLeftovers({ agentDir: dir, registry, createProbe, signal: aborted.signal }));
});

test("manual-only policies stay ineligible for removal even with a healthy inventory", async (t) => {
  const dir = await agentDir(t);
  const commands = [samples.apt, "sudo npm install -g fx-sudo", "docker run fx-run:1.0.0", "brew install --cask fx-cask", samples["shell-installer"],
    "HOMEBREW_PREFIX=/opt/other brew install fx-prefixed"];
  await writeSessions(dir, [commands]);
  const { registry, createProbe } = setup();
  const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
  assert.equal(report.candidates.length, commands.length);
  for (const candidate of report.candidates) {
    assert.equal(candidate.removal.eligible, false, `${candidate.evidence.manager} ${candidate.evidence.normalizedName}`);
  }
});

test("scan and review are read-only, offline and spawn nothing, and never offer Remove without an executor", async (t) => {
  const dir = await agentDir(t);
  const sessionsRoot = await writeSessions(dir, [Object.values(samples), [samples.npm]]);
  const before = new Map<string, string>();
  for (const name of await readdir(sessionsRoot)) before.set(name, createHash("sha256").update(await readFile(join(sessionsRoot, name))).digest("hex"));
  const saved = processMethods.map((name) => childProcess[name]);
  let spawned = 0;
  for (const name of processMethods) (childProcess as unknown as Record<string, unknown>)[name] = () => { spawned++; throw new Error(`${name} during scan`); };
  syncBuiltinESMExports();
  const prompts: string[][] = [];
  const notes: string[] = [];
  try {
    const { registry, createProbe } = setup();
    const report = await scanLeftovers({ agentDir: dir, registry, createProbe });
    await reviewLeftovers(report, {
      async select(_title, options) { prompts.push([...options]); return options[0]; },
      notify(message) { notes.push(message); },
    }, { state: createDecisionStore({ agentDir: dir }), registry }, { all: true });
  } finally {
    processMethods.forEach((name, index) => { (childProcess as unknown as Record<string, unknown>)[name] = saved[index]; });
    syncBuiltinESMExports();
  }
  assert.equal(spawned, 0);
  assert.ok(prompts.length > 0);
  assert.ok(prompts.every((options) => !options.includes("Remove")), "Remove must not be offered without an executor");
  assert.match(notes.at(-1) ?? "", /0 removed/);
  const after = await readdir(sessionsRoot);
  assert.deepEqual([...after].sort(), [...before.keys()].sort(), "no files added to or removed from the sessions tree");
  for (const name of after) {
    assert.equal(createHash("sha256").update(await readFile(join(sessionsRoot, name))).digest("hex"), before.get(name), `${name} was modified`);
  }
});
