import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerLeftovers } from "../src/command.ts";
import type { ShellCall } from "../src/contracts.ts";
import type { LeftoversList } from "../src/list.ts";
import type { RemovalOutcome, RemovalProposal } from "../src/removal.ts";
import { createDecisionStore, decisionSessionReference, type DecisionStore } from "../src/state.ts";

const scope = "/fixture/with space";
const timestamp = 1_740_000_000_000;
type Candidate = LeftoversList["candidates"][number];
type Options = NonNullable<Parameters<typeof registerLeftovers>[1]>;

function item(name: string, options: { stamp?: number; classification?: Candidate["confidence"]; sudo?: boolean; redacted?: boolean } = {}) {
  const { classification = "high", sudo = false, redacted = false, stamp = timestamp } = options;
  const identity = { manager: "npm", scope, normalizedName: name };
  const path = `/fixture/project/${name.replaceAll("/", "-")}.jsonl`;
  const call: ShellCall = { sessionPath: path, sessionId: `session-${name}`, callId: name, cwd: "/fixture/work", timestamp: stamp,
    result: { isError: false, exitCode: 0 },
    command: `NONSCOPE=private-env ${sudo ? "sudo " : ""}npm i -g ${name}@${redacted ? "private-registry-token" : "1.2.3"} # private-comment \x1b[31m`,
  };
  const reference = { file: { path, root: "/fixture/project" }, callIndex: 0, stamp: { size: 1, mtimeMs: 1, ctimeMs: 1, dev: 1, ino: 1 } };
  const candidate: Candidate = {
    identity, evidenceCount: 1, confidence: classification, visibility: classification === "probably-yours" ? "probably-yours" : "visible",
    reason: "Directory mtime is a weak signal, not proof of ownership.", removal: { eligible: !sudo && !redacted, reasons: sudo ? ["The recorded command used sudo."] : [] },
    inspection: { status: "installed", installedAt: stamp, fingerprint: { ...identity, executable: "/trusted/bin/npm", location: `${scope}/lib/node_modules/${name}`, version: "1.2.3" } },
    evidence: { identity, manager: "npm", normalizedName: name, requestedName: name, requestedVersion: redacted ? undefined : "1.2.3",
      manualOnly: sudo || redacted, uncertainty: [], command: { call, context: { sudo }, uncertainty: [] },
      source: { manager: "npm", normalizedName: name, timestamp: stamp, selector: redacted ? "redacted" : { exact: "1.2.3" },
        sudo, manualOnly: sudo || redacted, uncertainty: [], project: "fixture-project", reference },
    },
  };
  return { candidate, call };
}

type Choice = string | undefined | ((options: string[]) => string);
function command(mode: ExtensionCommandContext["mode"], choices: Choice[], options: Options) {
  const prompts: { title: string; options: string[] }[] = [];
  const notifications: string[] = [];
  const stderr: string[] = [];
  let handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
  const ui = new Proxy({
    async select(title: string, items: string[]) {
      assert.equal(mode, "tui", "non-TUI never prompts");
      assert.ok(choices.length, "unexpected prompt");
      prompts.push({ title, options: items });
      const next = choices.shift();
      return typeof next === "function" ? next(items) : next;
    },
    notify(text: string) { assert.ok(mode === "tui" || mode === "rpc"); notifications.push(text); },
    onTerminalInput() { assert.equal(mode, "tui"); return () => {}; },
  }, { get(target, key) { if (!(key in target)) assert.fail(`unexpected UI method ${String(key)}`); return Reflect.get(target, key); } });
  const ctx = { mode, hasUI: mode === "rpc" || mode === "tui", ui } as unknown as ExtensionCommandContext;
  registerLeftovers({ registerCommand(name, spec) { assert.equal(name, "leftovers"); handler = spec.handler; } }, {
    ...options, stderr: (message) => { stderr.push(message); },
  });
  return { run: (args: string) => handler!(args, ctx), prompts, notifications, stderr };
}

function setup(items: ReturnType<typeof item>[], state: DecisionStore, outcome: RemovalOutcome = { status: "removed", historyRecorded: true }) {
  let scanned = 0;
  const executions: RemovalProposal[] = [];
  const prepared: string[] = [];
  const options: Options = {
    state,
    async list({ all, kept = [] }) {
      scanned++;
      return { sessions: items.length, cacheHits: 0, unstableSessions: 0, unavailable: new Map(), candidates: items.map(({ candidate }) => {
        if (kept.some(({ normalizedName, manager, scope: prefix }) => normalizedName === candidate.identity?.normalizedName
          && manager === candidate.identity.manager && prefix === candidate.identity.scope)) return { ...candidate, visibility: "kept" };
        return all && candidate.visibility === "probably-yours" ? { ...candidate, visibility: "visible" } : candidate;
      }) };
    },
    async read(reference) { return items.find(({ call }) => call.sessionPath === reference.file.path)?.call; },
    async makeExecutor(fingerprint) {
      const proposal: RemovalProposal = { fingerprint, plan: { kind: "argv", executable: fingerprint.executable,
        args: ["--offline", "--ignore-scripts", `--prefix=${scope}`, "uninstall", "--", fingerprint.normalizedName] } };
      return {
        async prepare({ reference, evidence, mode }) {
          assert.equal(mode, "tui");
          assert.ok(reference && evidence.command.call.command.includes("private-env"));
          prepared.push(evidence.normalizedName);
          return { status: "ready", proposal };
        },
        async execute({ proposal: reviewed, mode, choice }) {
          assert.equal(mode, "tui"); assert.equal(choice, "remove"); assert.equal(reviewed, proposal);
          executions.push(reviewed);
          return outcome;
        },
      };
    },
  };
  return { options, executions, prepared, scans: () => scanned };
}

async function fixture(t: TestContext) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-leftovers-review-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  return { agentDir, state: createDecisionStore({ agentDir }) };
}

test("newest first, safe Enter skips, explicit Remove only, then Escape stops", async (t) => {
  const { state } = await fixture(t);
  const review = setup([item("newest", { stamp: timestamp + 2 }), item("second", { stamp: timestamp + 1 }), item("older"), item("unseen")], state);
  const tui = command("tui", [(choices) => choices[0], "Remove", undefined], review.options);
  await tui.run("");
  assert.deepEqual(review.prepared, ["newest", "second", "older"]);
  assert.deepEqual(review.executions.map(({ fingerprint }) => fingerprint.normalizedName), ["second"]);
  assert.equal(tui.prompts[0].options[0], "Skip for now");
  assert.match(tui.prompts[1].title, /Leftovers 2 of 4 — npm second@1\.2\.3/);
  assert.match(tui.prompts[1].title, /Found in: fixture-project/);
  assert.match(tui.prompts[1].title, /What the agent ran:\n  npm install --global second@1\.2\.3/);
  assert.match(tui.prompts[1].title, /If you choose Remove, this exact command will run \(no shell\):\n  .*'--prefix=\/fixture\/with space' uninstall -- second/);
  assert.match(tui.prompts[1].title, /Skip leaves it\. Keep hides it until you unkeep/);
  assert.doesNotMatch(JSON.stringify(tui.prompts), /private-env|private-comment|NONSCOPE|\\u001b/);
  assert.match(tui.notifications.at(-1)!, /Review stopped: 1 removed, 0 kept, 1 skipped, 0 failed, 0 unverified/);
});

test("stale, ambiguous or sudo evidence gets guidance instead of Remove", async (t) => {
  const { state } = await fixture(t);
  const stale = item("stale");
  const sudo = item("privileged", { sudo: true });
  const tag = item("tagged", { redacted: true, classification: "unknown" });
  const review = setup([stale, sudo, tag, item("changed")], state);
  const tui = command("tui", ["Remove", "Skip for now", "Skip for now", "Stop"], {
    ...review.options, read: async (ref) => ref.file.path === stale.call.sessionPath ? undefined
      : ref.file.path.endsWith("/changed.jsonl") ? { ...stale.call, timestamp: timestamp + 1 } : review.options.read!(ref),
  });
  await tui.run("");
  assert.deepEqual(review.prepared, []);
  assert.deepEqual(review.executions, []);
  assert.ok(tui.prompts.every(({ options }) => !options.includes("Remove")));
  assert.match(tui.prompts[0].title, /recorded command could not be re-read/);
  assert.match(tui.prompts[1].title, /sudo npm install/);
  assert.match(tui.prompts[2].title, /@<selector redacted>/);
  assert.doesNotMatch(tui.prompts[2].title, /private-registry-token/);
  assert.match(tui.notifications.at(-1)!, /Review stopped: 0 removed, 0 kept, 3 skipped/);
});

test("Keep survives a restarted command and Unkeep is an explicit second choice", async (t) => {
  const { state, agentDir } = await fixture(t);
  const record = item("kept-item");
  const first = setup([record], state);
  const tui = command("tui", ["Keep"], first.options);
  await tui.run("");
  assert.match(tui.notifications.at(-1)!, /1 kept/);
  const restarted = setup([record], createDecisionStore({ agentDir }));
  const hidden = command("tui", [], restarted.options);
  await hidden.run("");
  assert.match(hidden.notifications[0], /1 already kept/);
  const menu = command("tui", [(choices) => choices[1], (choices) => choices[0], (choices) => choices[1], "Unkeep"], restarted.options);
  await menu.run("kept");
  assert.equal(menu.prompts[0].options[0], "Done (no changes)");
  assert.equal(menu.prompts[1].options[0], "Keep (no changes)");
  assert.match(menu.notifications[0], /Cleared Keep.*Nothing was removed/);
  const visibleAgain = command("tui", ["Stop"], restarted.options);
  await visibleAgain.run("");
  assert.equal(visibleAgain.prompts.length, 1);
  assert.deepEqual(restarted.executions, []);
});

test("only all reviews Probably yours; list, print, JSON and RPC never review or mutate", async (t) => {
  const { state } = await fixture(t);
  const old = item("probably-old", { classification: "probably-yours" });
  const review = setup([old], state);
  const defaultTui = command("tui", [], review.options);
  await defaultTui.run("");
  assert.equal(defaultTui.prompts.length, 0);
  assert.match(defaultTui.notifications[0], /1 probably yours hidden/);
  const all = command("tui", ["Stop"], review.options);
  await all.run("all");
  assert.match(all.prompts[0].title, /Probably yours/);
  const noInteractiveOptions: Options = { ...review.options,
    read: async () => assert.fail("listing read source"), makeExecutor: async () => assert.fail("listing requested executor"),
    state: { read: state.read, keep: async () => assert.fail("listing called Keep"), unkeep: async () => assert.fail("listing called Unkeep"),
      recordVerifiedRemoval: async () => assert.fail("listing recorded removal") } };
  await state.keep({ manager: "npm", normalizedName: "kept-fixture", scope }, decisionSessionReference(old.call));
  for (const mode of ["tui", "print", "json", "rpc"] as const) {
    const cli = command(mode, [], noInteractiveOptions);
    await cli.run("list");
    if (mode !== "tui") {
      await cli.run(""); await cli.run("all"); await cli.run("kept");
      const output = mode === "rpc" ? cli.notifications : cli.stderr;
      assert.ok(output.some((line) => /Probably yours.*probably-old/.test(line)));
      assert.ok(output.some((line) => line.includes("npm kept-fixture")));
    }
  }
  assert.deepEqual(review.executions, []);
});

test("reports failed and unverified removal separately and corrupt state falls back to a list", async (t) => {
  const { state } = await fixture(t);
  for (const status of ["failed", "unverified"] as const) {
    const review = setup([item("tool")], state, { status, reason: "Verification did not finish." });
    const tui = command("tui", ["Remove"], review.options);
    await tui.run("");
    assert.match(tui.notifications.at(-1)!, status === "failed" ? /0 removed.*1 failed, 0 unverified/ : /0 removed.*0 failed, 1 unverified/);
    assert.equal(review.executions.length, 1);
  }
  const review = setup([item("tool")], { ...state, read: async () => ({ status: "blocked", canReviewDestructively: false, warning: "Corrupt fixture decisions." }) });
  const blocked = command("tui", [], review.options);
  await blocked.run("");
  assert.match(blocked.notifications[0], /Corrupt fixture decisions/);
  assert.match(blocked.notifications[1], /1 shown/);
  assert.deepEqual(review.prepared, []);
});
