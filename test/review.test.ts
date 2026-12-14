import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { reviewLeftovers } from "../src/review.ts";
import { host, tick } from "./fixtures/modal-host.ts";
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
  const reference = { file: { path, root: "/fixture/project" }, callIndex: 0, stamp: { size: 1, mtimeMs: 1, ctimeMs: 1, birthtimeMs: 1, dev: 1, ino: 1 } };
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
function command(mode: ExtensionCommandContext["mode"], choices: Choice[], options: Options, overviewChoices?: Choice[]) {
  const overviewPrompts: { title: string; options: string[] }[] = [];
  const visited = new Set<string>();
  const prompts: { title: string; options: string[] }[] = [];
  const notifications: string[] = [];
  const stderr: string[] = [];
  let handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
  const ui = new Proxy({
    async select(title: string, items: string[]) {
      assert.equal(mode, "tui", "non-TUI never prompts");
      const isOverview = title.startsWith("Leftovers · Pick an install");
      if (isOverview) {
        overviewPrompts.push({ title, options: items });
        if (!overviewChoices) {
          const next = choices.length ? items.slice(1).find((label) => !visited.has(label)) : undefined;
          if (next) visited.add(next);
          return next ?? items[0];
        }
      } else prompts.push({ title, options: items });
      const queue = isOverview ? overviewChoices! : choices;
      assert.ok(queue.length, "unexpected prompt");
      const next = queue.shift();
      return typeof next === "function" ? next(items) : next;
    },
    notify(text: string) { assert.ok(mode === "tui" || mode === "rpc"); notifications.push(text); },
    onTerminalInput() { assert.equal(mode, "tui"); return () => {}; },
    setStatus() { assert.equal(mode, "tui"); },
  }, { get(target, key) { if (!(key in target)) assert.fail(`unexpected UI method ${String(key)}`); return Reflect.get(target, key); } });
  const ctx = { mode, hasUI: mode === "rpc" || mode === "tui", ui } as unknown as ExtensionCommandContext;
  registerLeftovers({ registerCommand(name, spec) { assert.equal(name, "leftovers"); handler = spec.handler; } }, {
    ...options, stderr: (message) => { stderr.push(message); },
  });
  return { run: (args: string) => handler!(args, ctx), prompts, overviewPrompts, notifications, stderr };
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

test("themed navigation wraps between packages only and explains missing binaries", async (t) => {
  const { state } = await fixture(t);
  const gone = item("hey").candidate;
  const report: LeftoversList = { sessions: 3, cacheHits: 0, unstableSessions: 0, unavailable: new Map(),
    candidates: [item("first").candidate, item("last", { sudo: true }).candidate,
      { ...gone, confidence: "gone", visibility: "gone", evidence: { ...gone.evidence, manager: "go", normalizedName: "example.org/hey" } }] };
  const h = host(40);
  const ui = { ...h.ui, select: assert.fail, notify: assert.fail };
  const done = reviewLeftovers(report, ui as unknown as ExtensionCommandContext["ui"], { state }, { overview: true });
  await tick();
  const first = h.text(72);
  assert.match(first, /› first@/);
  assert.match(first, /Not found now: hey \(go\)/);
  await h.press("k");
  assert.match(h.text(72), /› last@/);
  assert.equal(h.size(72), "26x72");
  await h.press("j");
  assert.equal(h.text(72), first);
  await h.press("cancel");
  await done;
  assert.ok(h.closed);
});

test("Remove runs inside the same panel, then returns to the list on the next row", async (t) => {
  const { state } = await fixture(t);
  const review = setup([item("first"), item("second"), item("manual", { sudo: true })], state);
  const report = await review.options.list!({ readOnly: false, signal: new AbortController().signal });
  const h = host(40);
  const notes: string[] = [];
  const ui = { ...h.ui, select: assert.fail, notify: (text: string) => { notes.push(text); } };
  const done = reviewLeftovers(report, ui as unknown as ExtensionCommandContext["ui"],
    { state, read: review.options.read, makeExecutor: review.options.makeExecutor }, { overview: true });
  await tick();
  await h.press("j", "confirm");
  await tick();
  assert.match(h.text(), /second@1\.2\.3/);
  assert.match(h.text(), /→ Skip for now/);
  await h.press("j", "j");
  assert.match(h.text(), /→ Remove/);
  await h.press("confirm");
  await tick();
  assert.equal(review.executions.length, 1);
  const back = h.text();
  assert.match(back, /✓ Removed second@1\.2\.3\. Verified it’s gone\./);
  assert.doesNotMatch(back, /│ {4}second@|› second@/);
  // The removed row's place is taken by the next one.
  assert.match(back, /› manual@/);
  assert.equal(h.overlays, 1);
  assert.equal(h.closed, false);
  await h.press("cancel");
  await done;
  assert.ok(h.closed);
  assert.deepEqual(notes, ["Review stopped: 1 removed, 0 kept, 0 skipped, 0 failed, 0 unverified."]);
});

test("a failed removal keeps the package in the list, focused, with the reason", async (t) => {
  const { state } = await fixture(t);
  const review = setup([item("first"), item("second"), item("third")], state,
    { status: "blocked", reason: "The source session changed or could not be read." });
  const report = await review.options.list!({ readOnly: false, signal: new AbortController().signal });
  const h = host(40);
  const ui = { ...h.ui, select: assert.fail, notify() {} };
  const done = reviewLeftovers(report, ui as unknown as ExtensionCommandContext["ui"],
    { state, read: review.options.read, makeExecutor: review.options.makeExecutor }, { overview: true });
  await tick();
  await h.press("j", "confirm");
  await tick();
  await h.press("j", "j", "confirm");
  await tick();
  assert.equal(review.executions.length, 1);
  const back = h.text();
  assert.match(back.replace(/[│\s]+/g, " "), /! Not removed: second@1\.2\.3\. The source session changed or could not be read\./);
  // Still installed, so still listed, in its place, with the cursor on it.
  assert.match(back, /› second@1\.2\.3/);
  assert.ok(back.indexOf("first@") < back.indexOf("› second@") && back.indexOf("› second@") < back.indexOf("third@"));
  await h.press("cancel");
  await done;
});

test("plain fallback starts on Done, opens a selected item, and Escape returns without mutating", async (t) => {
  const { state } = await fixture(t);
  const review = setup([item("first"), item("second"), item("manual", { sudo: true })], state);
  const tui = command("tui", [undefined, "Remove"], review.options, [
    (choices) => choices.find((label) => label.includes("second@"))!,
    (choices) => choices.find((label) => label.includes("second@"))!,
    (choices) => choices[0],
  ]);
  await tui.run("");
  assert.equal(tui.overviewPrompts.length, 3);
  assert.equal(tui.overviewPrompts[0].options[0], "Done");
  assert.match(tui.overviewPrompts[0].title, /Ready to review: 2 · Manual review only: 1 · Kept: 0/);
  assert.match(tui.overviewPrompts[0].options.at(-1)!, /Manual.*manual@/);
  assert.ok(tui.overviewPrompts[1].options.some((label) => label.includes("second@")));
  assert.ok(!tui.overviewPrompts[2].options.some((label) => label.includes("second@")));
  assert.deepEqual(review.prepared, ["second", "second"]);
  assert.deepEqual(review.executions.map(({ fingerprint }) => fingerprint.normalizedName), ["second"]);
});

test("empty overview explains scope and incomplete sessions without a completion message", async (t) => {
  const { state } = await fixture(t);
  const review = setup([], state);
  const tui = command("tui", [], {
    ...review.options, list: async (options) => ({ ...await review.options.list!(options), sessions: 5, unstableSessions: 2 }),
  });
  await tui.run("");
  assert.deepEqual(tui.overviewPrompts, []);
  assert.equal(tui.notifications.length, 1);
  assert.match(tui.notifications[0], /No installs eligible for removal[\s\S]*2 session\(s\) could not be fully read[\s\S]*built-in bash/);
  assert.doesNotMatch(tui.notifications[0], /Review complete/);
});

test("safe Enter skips, explicit Remove only, then Escape returns to the overview", async (t) => {
  const { state } = await fixture(t);
  const review = setup([item("newest", { stamp: timestamp + 2 }), item("second", { stamp: timestamp + 1 }), item("older"), item("unseen")], state);
  const tui = command("tui", [(choices) => choices[0], "Remove", undefined], review.options);
  await tui.run("");
  assert.deepEqual(review.prepared, ["newest", "second", "older"]);
  assert.deepEqual(review.executions.map(({ fingerprint }) => fingerprint.normalizedName), ["second"]);
  assert.equal(tui.prompts[0].options[0], "Skip for now");
  assert.match(tui.prompts[1].title, /Leftovers · 2 of 4 — npm second@1\.2\.3/);
  assert.match(tui.prompts[1].title, /Found in: work/);
  assert.match(tui.prompts[1].title, /What the agent ran:\n  npm install --global second@1\.2\.3/);
  assert.match(tui.prompts[1].title, /If you choose Remove, this exact command will run \(no shell\):\n  .*'--prefix=\/fixture\/with space' uninstall -- second/);
  assert.match(tui.prompts[1].title, /Skip sets this item aside for this scan\. Keep hides it until you unkeep/);
  assert.doesNotMatch(JSON.stringify(tui.prompts), /private-env|private-comment|NONSCOPE|\\u001b/);
  assert.match(tui.notifications.at(-1)!, /Review stopped: 1 removed, 0 kept, 1 skipped, 0 failed, 0 unverified/);
});

test("stale, ambiguous or sudo evidence gets guidance instead of Remove", async (t) => {
  const { state } = await fixture(t);
  const stale = item("stale");
  const sudo = item("privileged", { sudo: true });
  const tag = item("tagged", { redacted: true, classification: "unknown" });
  const review = setup([stale, sudo, tag, item("changed")], state);
  const tui = command("tui", ["Skip for now", "Skip for now", "Skip for now", "Back to overview"], {
    ...review.options, read: async (ref) => ref.file.path === stale.call.sessionPath ? undefined
      : ref.file.path.endsWith("/changed.jsonl") ? { ...stale.call, timestamp: timestamp + 1 } : review.options.read!(ref),
  });
  await tui.run("");
  assert.deepEqual(review.prepared, []);
  assert.deepEqual(review.executions, []);
  assert.ok(tui.prompts.every(({ options }) => !options.includes("Remove")));
  assert.match(tui.prompts.find(({ title }) => title.includes("npm stale@"))!.title, /recorded command could not be re-read/);
  assert.ok(tui.prompts.some(({ title }) => /sudo npm install/.test(title)));
  assert.ok(tui.prompts.some(({ title }) => /@<selector redacted>/.test(title)));
  assert.doesNotMatch(JSON.stringify(tui.prompts), /private-registry-token/);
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
  assert.match(hidden.notifications[0], /Kept: 1/);
  const menu = command("tui", [(choices) => choices[1], (choices) => choices[0], (choices) => choices[1], "Unkeep"], restarted.options);
  await menu.run("kept");
  assert.equal(menu.prompts[0].options[0], "Done (no changes)");
  assert.equal(menu.prompts[1].options[0], "Keep (no changes)");
  assert.match(menu.notifications[0], /Cleared Keep.*Nothing was removed/);
  const visibleAgain = command("tui", ["Back to overview"], restarted.options);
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
  const all = command("tui", ["Back to overview"], review.options);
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
