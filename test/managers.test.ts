import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance, type ConformanceFixture } from "../fixtures/adapter-conformance.ts";
import { createManualManager, fakeInventory } from "../fixtures/manual-manager.ts";
import type { ProbeRequest, ProbeResult } from "../src/contracts.ts";
import { scanLeftovers } from "../src/list.ts";
import { managerAdapters } from "../src/managers/index.ts";
import { npmAdapter } from "../src/managers/npm.ts";
import type { ManagerAdapter } from "../src/managers/types.ts";
import { reviewLeftovers } from "../src/review.ts";
import { readSession } from "../src/sessions.ts";
import { createDecisionStore } from "../src/state.ts";

const executable = "/conformance/node/lib/node_modules/npm/bin/npm-cli.js";
const executableStamp = "a".repeat(64);

async function npmFixture(): Promise<ConformanceFixture> {
  const prefix = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-conformance-")));
  const root = join(prefix, "lib", "node_modules");
  const packages: Record<string, string> = { "conf-a": "1.0.0", "conf-b": "2.0.0" };
  for (const [name, version] of Object.entries(packages)) {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, "package.json"), JSON.stringify({ name, version }));
  }
  const listing = (names: string[]) => JSON.stringify({ name: "lib",
    dependencies: Object.fromEntries(names.map((name) => [name, { version: packages[name], overridden: false }])) });
  return {
    respond({ id, parameters }: ProbeRequest): ProbeResult {
      const reply = (stdout: string): ProbeResult => ({ status: "ok", executable, executableStamp, stdout });
      if (id === "npm.root") return reply(`${root}\n`);
      if (id === "npm.list") return reply(listing(Object.keys(packages)));
      if (id === "npm.package") return packages[parameters[0]] ? reply(listing([parameters[0]])) : { status: "unknown", reason: "failed" };
      return { status: "unknown", reason: "unsafe" };
    },
    cleanup: () => rm(prefix, { recursive: true, force: true }),
  };
}

adapterConformance({
  adapter: npmAdapter,
  installed: ["conf-a", "conf-b"],
  matching: ["npm i -g conf-a", "npm install --global --no-audit conf-a@1.0.0", "cd elsewhere && npm add -g conf-b@2.0.0"],
  rejected: ["npm install conf-a", "npm i -g ./local", "npm i -g --prefix /other conf-a", "npm i -g 'a;b'", "npm i -g $(id)",
    "echo npm i -g conf-a", "npm i -g --unknown-flag conf-a", "npm i -g https://example.invalid/x.tgz"],
  fixture: npmFixture,
});

adapterConformance({
  adapter: createManualManager(),
  installed: ["tool-a", "tool-b"],
  matching: ["fakepm add tool-a", "cd x && fakepm add tool-b"],
  rejected: ["fakepm add", "fakepm add ../x", "fakepm add tool-a extra", "fakepm remove tool-a", "echo fakepm add tool-a"],
  fixture: async () => ({ respond: fakeInventory({ "tool-a": "1.0.0", "tool-b": "2.0.0" }) }),
});

test("registry convention: one sorted, unique entry per src/managers/<id>.ts exporting <id>Adapter", async () => {
  const ids = managerAdapters.map(({ id }) => id);
  assert.deepEqual(ids, [...new Set(ids)].sort());
  for (const adapter of managerAdapters) {
    const module = await import(`../src/managers/${adapter.id}.ts`) as Record<string, unknown>;
    const exported = `${adapter.id.replace(/-([a-z0-9])/g, (_match, next: string) => next.toUpperCase())}Adapter`;
    assert.equal(module[exported], adapter, `src/managers/${adapter.id}.ts must export ${exported}`);
  }
});

async function sessions(t: TestContext, ...commands: string[]) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-leftovers-registry-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, "sessions", "--registry--");
  await mkdir(dir, { recursive: true });
  const time = Date.now() - 60_000;
  const rows: object[] = [{ type: "session", version: 3, id: "registry", cwd: "/fixture", timestamp: new Date(time).toISOString() }];
  commands.forEach((command, index) => rows.push(
    { type: "message", timestamp: new Date(time).toISOString(), message: { role: "assistant", timestamp: time + index,
      content: [{ type: "toolCall", id: `c${index}`, name: "bash", arguments: { command } }] } },
    { type: "message", timestamp: new Date(time).toISOString(), message: { role: "toolResult", toolCallId: `c${index}`, toolName: "bash", isError: false } },
  ));
  await writeFile(join(dir, "session.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  let reads = 0;
  const read: typeof readSession = (...args) => { reads++; return readSession(...args); };
  return { agentDir, read, reads: () => { const value = reads; reads = 0; return value; } };
}

const strict = (adapter: ManagerAdapter): ManagerAdapter => ({ ...adapter,
  runtime: async () => assert.fail(`${adapter.id} runtime resolved without evidence`),
  inspectCurrent: async () => assert.fail(`${adapter.id} probed without evidence`) });
const offline = (adapter: ManagerAdapter): ManagerAdapter => ({ ...adapter, runtime: async () => ({ trustedRoots: ["/fixture"], binDirectories: ["/fixture/bin"] }) });
const unavailable = () => ({ run: async (): Promise<ProbeResult> => ({ status: "unknown", reason: "unavailable" }) });

test("a changed registry invalidates cached extraction, and managers without evidence are never probed", async (t) => {
  const npmOnly = await sessions(t, "npm i -g conf-a");
  const base = { agentDir: npmOnly.agentDir, read: npmOnly.read, createProbe: unavailable };
  await scanLeftovers({ ...base, registry: [offline(npmAdapter)] });
  assert.equal(npmOnly.reads(), 1);
  await scanLeftovers({ ...base, registry: [offline(npmAdapter)] });
  assert.equal(npmOnly.reads(), 0, "unchanged registry should hit the cache");
  const added = await scanLeftovers({ ...base, registry: [strict(createManualManager()), offline(npmAdapter)] });
  assert.equal(npmOnly.reads(), 1, "adding an adapter must invalidate cached extraction");
  assert.deepEqual(added.candidates.map(({ evidence }) => evidence.manager), ["npm"]);
  const bumped = { ...createManualManager(), detectorVersion: 2 };
  await scanLeftovers({ ...base, registry: [strict(bumped), offline(npmAdapter)] });
  assert.equal(npmOnly.reads(), 1, "a detector version bump must invalidate cached extraction");

  const fakeOnly = await sessions(t, "fakepm add tool-a");
  const report = await scanLeftovers({ agentDir: fakeOnly.agentDir, registry: [strict(npmAdapter), createManualManager()],
    createProbe: () => ({ run: async (request) => fakeInventory({ "tool-a": "1.0.0" })(request) }) });
  assert.deepEqual(report.candidates.map(({ evidence, inspection }) => [evidence.manager, inspection?.status]), [["fakepm", "installed"]]);
});

test("a manual-only adapter is listed and reviewed with guidance but never offered Remove", async (t) => {
  const { agentDir } = await sessions(t, "fakepm add tool-a");
  const registry = [createManualManager()];
  const report = await scanLeftovers({ agentDir, registry, createProbe: () => ({ run: async (request) => fakeInventory({ "tool-a": "1.0.0" })(request) }) });
  const prompts: { title: string; options: string[] }[] = [];
  const notes: string[] = [];
  await reviewLeftovers(report, {
    async select(title, options) { prompts.push({ title, options }); return options[0]; },
    notify(message) { notes.push(message); },
  }, { state: createDecisionStore({ agentDir }), registry });
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].options.includes("Remove"));
  assert.match(prompts[0].title, /fakepm tool-a@1\.0\.0/);
  assert.match(prompts[0].title, /Source \(redacted excerpt\): fakepm add tool-a/);
  assert.match(prompts[0].title, /Manual command \(copy only after review\): fakepm remove tool-a/);
  assert.match(notes.at(-1)!, /0 removed, 0 kept, 1 skipped/);
});
