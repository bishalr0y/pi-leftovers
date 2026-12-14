import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerLeftovers } from "../src/command.ts";
import type { ProbeRequest, ReadOnlyProbe } from "../src/contracts.ts";
import { npmAdapter } from "../src/managers/npm.ts";
import type { ManagerAdapter } from "../src/managers/types.ts";
import { formatLeftovers, scanLeftovers, type LeftoversList } from "../src/list.ts";
import type { DecisionStore } from "../src/state.ts";

const empty: LeftoversList = { candidates: [], sessions: 0, cacheHits: 0, unstableSessions: 0, unavailable: new Map() };
const emptyState: DecisionStore = {
  read: async () => ({ status: "ok", canReviewDestructively: true, state: { version: 1, entries: [] } }),
  keep: async () => assert.fail("unexpected keep"), unkeep: async () => assert.fail("unexpected unkeep"),
  recordVerifiedRemoval: async () => assert.fail("unexpected removal"),
};

function harness(mode: ExtensionCommandContext["mode"], list?: Parameters<typeof registerLeftovers>[1], signal?: AbortSignal) {
  const notify: string[] = [];
  const statuses: (string | undefined)[] = [];
  const stderr: string[] = [];
  let input: Parameters<ExtensionCommandContext["ui"]["onTerminalInput"]>[0] | undefined;
  let handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
  const ui = new Proxy({
    notify(message: string) { notify.push(message); },
    setStatus(key: string, text: string | undefined) { assert.equal(key, "pi-leftovers"); statuses.push(text); },
    onTerminalInput(listener: NonNullable<typeof input>) {
      assert.equal(mode, "tui");
      input = listener;
      return () => { input = undefined; };
    },
  }, {
    get(target, property) {
      if (property !== "notify" && property !== "onTerminalInput" && property !== "setStatus") assert.fail(`Unexpected UI access: ${String(property)}`);
      if (mode === "json" || mode === "print") assert.fail(`Noninteractive UI access: ${String(property)}`);
      return target[property];
    },
  });
  const ctx = new Proxy({ mode, ui, signal, hasUI: mode === "tui" || mode === "rpc" }, {
    get(target, key) {
      if (key !== "mode" && key !== "ui" && key !== "signal") assert.fail(`Unexpected command context access: ${String(key)}`);
      return target[key];
    },
  }) as unknown as ExtensionCommandContext;
  const api: Pick<ExtensionAPI, "registerCommand"> = {
    registerCommand(name, command) { assert.equal(name, "leftovers"); handler = command.handler; },
  };
  const pi = new Proxy(api, {
    get(target, key) {
      if (key !== "registerCommand") assert.fail(`Unexpected Pi API access: ${String(key)}`);
      return target[key];
    },
  });
  registerLeftovers(pi, { state: emptyState, ...list, stderr: (message) => stderr.push(message) });
  assert.ok(handler);
  return { notify, stderr, statuses, get input() { return input; }, run: (args: string) => handler!(args, ctx) };
}

test("delivers list and help through mode-specific output, including RPC with hasUI true", async () => {
  for (const mode of ["tui", "rpc", "print", "json"] as const) {
    const calls: boolean[] = [];
    const fake = harness(mode, { list: async ({ readOnly }) => { calls.push(readOnly); return empty; } });
    await fake.run("remove-all");
    await fake.run(" list ");
    const messages = mode === "tui" || mode === "rpc" ? fake.notify : fake.stderr;
    assert.match(messages[0], /Usage: \/leftovers list/);
    assert.match(messages[1], /Scanned 0 Pi session\(s\).*0 gone, 0 unknown, 0 skipped/);
    assert.deepEqual(calls, [mode !== "tui"]);
    assert.equal(mode === "tui" || mode === "rpc" ? fake.stderr.length : fake.notify.length, 0);
    assert.equal(fake.input, undefined);
    assert.deepEqual(fake.statuses, mode === "tui" ? ["Scanning saved Pi sessions… · Esc to cancel", undefined] : []);
  }
});

test("cancels on Esc, allows only one command at once, and obeys the host signal", async () => {
  const fake = harness("tui", { list: ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }) });
  const running = fake.run("list");
  await fake.run("list");
  assert.match(fake.notify[0], /already running/);
  assert.deepEqual(fake.input?.("\x1b"), { consume: true });
  await running;
  assert.match(fake.notify[1], /cancelled/);
  assert.equal(fake.input, undefined);
  assert.deepEqual(fake.statuses, ["Scanning saved Pi sessions… · Esc to cancel", undefined]);
  const aborted = harness("rpc", { list: async () => assert.fail("should not start a scan") }, AbortSignal.abort());
  await aborted.run("list");
  assert.match(aborted.notify[0], /cancelled/);
});

const time = "2025-01-03T00:00:00.000Z";
const timestamp = Date.parse(time);

async function fixture(t: TestContext) {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-list-")));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const project = join(agentDir, "sessions", "--test-project--");
  const prefix = join(agentDir, "fixture-prefix");
  const modules = join(prefix, "lib", "node_modules");
  await mkdir(project, { recursive: true });
  const path = join(project, "fixture.jsonl");
  const command = "TOKEN=private-value npm i -g @fixture/tool@1.2.3 missing";
  await writeFile(path, [
    { type: "session", id: "fixture", cwd: "/fixture/project", version: 3, timestamp: time },
    { type: "message", timestamp: time, message: { role: "assistant", content: [
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command } },
    ] } },
    { type: "message", timestamp: time, message: { role: "toolResult", toolCallId: "call-1", toolName: "bash",
      isError: false, content: [{ type: "text", text: "secret-tool-output" }] } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  await mkdir(join(modules, "@fixture", "tool"), { recursive: true });
  await writeFile(join(modules, "@fixture", "tool", "package.json"), JSON.stringify({ name: "@fixture/tool", version: "1.2.3" }));
  return { agentDir, path, prefix, modules };
}

test("synthetic list twice uses cached evidence and fresh batched npm inventory, with no raw transcript output", async (t) => {
  const { agentDir, path, prefix, modules } = await fixture(t);
  await utimes(join(modules, "@fixture", "tool"), timestamp / 1000, timestamp / 1000);
  const bytes = await readFile(path);
  const mtime = (await stat(path)).mtimeMs;
  const calls: ProbeRequest[] = [];
  const probe: ReadOnlyProbe = {
    async run(request) {
      calls.push(request);
      const executable = "/fixture/bin/npm";
      if (request.id === "npm.root") return { status: "ok", executable, stdout: modules };
      assert.equal(request.id, "npm.list", "only inventory operations may run");
      return { status: "ok", executable, stdout: JSON.stringify({ name: "lib", dependencies: { "@fixture/tool": { version: "1.2.3" } } }) };
    },
  };
  const runtime = async () => ({ trustedRoots: ["/fixture"], binDirectories: ["/fixture/bin"] });
  const registry: ManagerAdapter[] = [
    { ...npmAdapter, runtime },
    { ...npmAdapter, id: "other", detect: () => [], runtime: async () => assert.fail("irrelevant manager"), inspectCurrent: async () => assert.fail("irrelevant manager") },
  ];
  const createProbe = () => probe;
  const cold = await scanLeftovers({ agentDir, registry, createProbe, now: () => timestamp });
  const warm = await scanLeftovers({ agentDir, registry, createProbe, now: () => timestamp, readOnly: true });
  assert.deepEqual([cold.cacheHits, warm.cacheHits], [0, 1]);
  assert.deepEqual(calls.map(({ id }) => id), ["npm.root", "npm.list", "npm.root", "npm.list"]);
  assert.deepEqual(warm.candidates, cold.candidates);
  const message = formatLeftovers(warm);
  assert.match(message, /1 cache hit\(s\).*1 shown, 1 gone, 0 unknown, 0 skipped/);
  for (const part of ["High", "npm @fixture/tool@1.2.3", prefix, "--test-project--", time, "not proof of ownership"]) {
    assert.ok(message.includes(part), part);
  }
  for (const privateText of ["private-value", "secret-tool-output", "npm i -g", path]) assert.ok(!message.includes(privateText));
  assert.deepEqual(await readFile(path), bytes);
  assert.equal((await stat(path)).mtimeMs, mtime);
});

test("non-TUI scans do not create cache or state; missing npm is reported as unknown", async (t) => {
  const { agentDir } = await fixture(t);
  const registry: ManagerAdapter[] = [{ ...npmAdapter, runtime: async () => undefined }];
  const list = await scanLeftovers({ agentDir, registry, readOnly: true });
  assert.match(formatLeftovers(list), /2 unknown/);
  assert.match(formatLeftovers(list), /npm inventory unavailable: npm is not available in a trusted location/);
  await assert.rejects(stat(join(agentDir, "leftovers")), { code: "ENOENT" });
});

test("abort reaches the extraction reader and stops before inventory", async (t) => {
  const { agentDir } = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(scanLeftovers({
    agentDir, readOnly: true, signal: controller.signal,
    registry: [{ ...npmAdapter, runtime: async () => assert.fail("runtime after abort"), inspectCurrent: async () => assert.fail("inventory after abort") }],
    async read(_file, _report, signal) {
      assert.equal(signal, controller.signal);
      controller.abort();
      signal.throwIfAborted();
      return [];
    },
  }), { name: "AbortError" });
});
