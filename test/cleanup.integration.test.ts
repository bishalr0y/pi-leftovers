// End-to-end cleanup loop against a real, local npm using disposable prefixes.
// Run explicitly with: LEFTOVERS_INTEGRATION_REQUIRED=1 npm run test:integration
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerLeftovers } from "../src/command.ts";
import piLeftovers from "../src/index.ts";
import { scanLeftovers } from "../src/list.ts";
import { localNpmRuntime, npmAdapter } from "../src/managers/npm.ts";
import type { ManagerAdapter } from "../src/managers/types.ts";
import { createNpmManager } from "../src/npm-inventory.ts";
import { npmProbeDefinitions } from "../src/npm-probes.ts";
import { createDecisionStore, decisionSessionReference } from "../src/state.ts";

const guard = fileURLToPath(new URL("../fixtures/network-guard.mjs", import.meta.url));
const runtime = await localNpmRuntime();
const npm = runtime && join(runtime.binDirectories[0], "npm");
const available = Boolean(npm && existsSync(npm));
const required = process.env.LEFTOVERS_INTEGRATION_REQUIRED === "1";
const skip = !available && !required ? "npm is not installed next to this Node runtime" : false;

const names = ["a", "kept", "failed", "branch", "user", "changed", "sudo", "old", "unrelated"].map((id) => `leftovers-fixture-${id}`);
const target = "leftovers-fixture-a";

describe("npm cleanup loop in isolation", { skip }, () => {
  let root: string;
  let agentDir: string;
  let p1: string;
  let p2: string;
  let sentinel: string;
  let injected: string;
  let networkLog: string;
  let sessionPath: string;
  let tarballs: Map<string, string>;
  let sessionBytes: Buffer;
  let sessionMtime: number;
  const saved = { HOME: process.env.HOME, PI: process.env.PI_CODING_AGENT_DIR, LOG: process.env.LEFTOVERS_NETWORK_LOG };

  function runNpm(args: string[]) {
    const result = spawnSync(npm!, args, {
      cwd: join(root, "work"), encoding: "utf8", timeout: 60_000,
      env: {
        PATH: runtime!.binDirectories.join(":"), HOME: join(root, "home"), npm_config_cache: join(root, "npm-cache"),
        npm_config_userconfig: join(root, "home", ".npmrc"), npm_config_registry: "http://127.0.0.1:9/",
        npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false",
        NODE_OPTIONS: `--import=${guard}`, LEFTOVERS_NETWORK_LOG: networkLog,
      },
    });
    assert.equal(result.status, 0, `npm ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout;
  }
  const install = (prefix: string, items: string[]) => runNpm(["install", "--global", `--prefix=${prefix}`, "--ignore-scripts",
    "--offline", "--no-audit", "--no-fund", ...items.map((name) => tarballs.get(name)!)]);
  const modules = (prefix: string) => join(prefix, "lib", "node_modules");
  const installed = async (prefix: string) => (await readdir(modules(prefix))).filter((name) => name.startsWith("leftovers-")).sort();

  // Production scans the default prefix of this Node install; here the scope is the disposable prefix.
  const registry = (): ManagerAdapter[] => {
    const manager = createNpmManager();
    return [{ ...npmAdapter, probeDefinitions: () => npmProbeDefinitions([p1]), async inspectCurrent(targets, probe) {
      const inspections = await manager.inspect(targets.map((normalizedName) => ({ manager: "npm", scope: p1, normalizedName })), probe);
      return { status: "ok", scope: p1, inspections };
    } }];
  };

  function command(mode: ExtensionCommandContext["mode"], answer?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined) {
    const prompts: { title: string; options: string[] }[] = [];
    const notes: string[] = [];
    const stderr: string[] = [];
    let handler: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
    const state = createDecisionStore({ agentDir });
    registerLeftovers({ registerCommand: (_name, spec) => { handler = spec.handler; } }, {
      state, stderr: (text) => { stderr.push(text); },
      registry: registry(), list: (options) => scanLeftovers({ ...options, agentDir, registry: registry() }),
    });
    const ui = {
      async select(title: string, options: string[]) {
        assert.equal(mode, "tui", "only the TUI may prompt");
        if (title.startsWith("Leftovers · Pick an install")) return options[1] ?? options[0];
        prompts.push({ title, options });
        assert.ok(answer, `unexpected prompt: ${title.split("\n")[0]}`);
        return answer(title, options);
      },
      notify(text: string) { assert.ok(mode === "tui" || mode === "rpc"); notes.push(text); },
      onTerminalInput: () => () => {},
      setStatus: () => {},
    };
    const ctx = { mode, hasUI: mode === "tui" || mode === "rpc", ui } as unknown as ExtensionCommandContext;
    return { run: (args: string) => handler!(args, ctx), prompts, notes, stderr, state };
  }

  before(async () => {
    assert.ok(available, "npm must be installed next to this Node runtime");
    root = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-integration-")));
    agentDir = join(root, "agent");
    p1 = join(root, "prefix-one");
    p2 = join(root, "prefix-two");
    sentinel = join(root, "lifecycle-script-ran");
    injected = join(root, "injection-ran");
    networkLog = join(root, "network.log");
    process.env.HOME = join(root, "home");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.LEFTOVERS_NETWORK_LOG = networkLog;
    await import(guard); // this test process: block any socket or DNS use from here on
    for (const dir of ["home", "work", "npm-cache", "packages", "tarballs", "agent/sessions/--fixture-project--"]) {
      await mkdir(join(root, dir), { recursive: true });
    }
    const script = `node -e "require('fs').writeFileSync('${sentinel}','ran')"`;
    const scripts = Object.fromEntries(["preinstall", "install", "postinstall", "preuninstall", "uninstall", "postuninstall"].map((hook) => [hook, script]));
    tarballs = new Map();
    for (const name of names) {
      const dir = join(root, "packages", name);
      await mkdir(dir);
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0", license: "MIT", scripts }));
      tarballs.set(name, join(root, "tarballs", `${name}-1.0.0.tgz`));
    }
    runNpm(["pack", "--ignore-scripts", `--pack-destination=${join(root, "tarballs")}`, ...names.map((name) => join(root, "packages", name))]);
    install(p1, names);
    install(p2, [target]);

    const installedAt = (await stat(join(modules(p1), target))).mtimeMs;
    await utimes(join(modules(p1), "leftovers-fixture-old"), (installedAt - 7_200_000) / 1000, (installedAt - 7_200_000) / 1000);
    const at = (seconds: number) => Math.floor(installedAt) - seconds * 1000;
    const iso = (time: number) => new Date(time).toISOString();
    const rows: object[] = [{ type: "session", version: 3, id: "fixture-session", cwd: "/fixture/project", timestamp: iso(at(600)) }];
    let previous: string | null = null;
    const agentCall = (id: string, command: string, time: number, error = false, parent = previous) => {
      rows.push({ type: "message", id: `call-${id}`, parentId: parent, timestamp: iso(time),
        message: { role: "assistant", timestamp: time, content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] } });
      rows.push({ type: "message", id: `result-${id}`, parentId: `call-${id}`, timestamp: iso(time + 500), message: {
        role: "toolResult", toolCallId: id, toolName: "bash", isError: error, timestamp: time + 500,
        content: [{ type: "text", text: error ? "npm ERR! fixture failure\n\nCommand exited with code 1" : "added 1 package" }] } });
      previous = `result-${id}`;
    };
    agentCall("old", "npm i -g leftovers-fixture-old@1.0.0", at(70));
    agentCall("kept", "npm i -g leftovers-fixture-kept@1.0.0", at(60));
    agentCall("failed", "npm i -g leftovers-fixture-failed@1.0.0", at(55), true);
    const fork: string | null = previous;
    agentCall("branch", "cd app && npm i -g leftovers-fixture-branch@1.0.0", at(50));
    rows.push({ type: "branch_summary", id: "switch", parentId: fork, fromId: previous, timestamp: iso(at(48)), summary: "abandoned branch" });
    previous = "switch";
    rows.push({ type: "message", id: "bang", parentId: previous, timestamp: iso(at(45)), message: {
      role: "bashExecution", command: "npm i -g leftovers-fixture-user@1.0.0", output: "", exitCode: 0, cancelled: false, truncated: false, timestamp: at(45) } });
    previous = "bang";
    agentCall("sudo", "sudo npm i -g leftovers-fixture-sudo@1.0.0", at(40));
    agentCall("injection", `npm i -g 'x;touch ${injected}' "$(touch ${injected})"`, at(35));
    agentCall("a", "TOKEN=fixture-secret npm i -g leftovers-fixture-a@1.0.0", at(30));
    agentCall("changed", "npm i -g leftovers-fixture-changed@1.0.0", at(20));
    sessionPath = join(agentDir, "sessions", "--fixture-project--", "fixture.jsonl");
    await writeFile(sessionPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    sessionBytes = await readFile(sessionPath);
    sessionMtime = (await stat(sessionPath)).mtimeMs;
    await createDecisionStore({ agentDir }).keep({ manager: "npm", scope: p1, normalizedName: "leftovers-fixture-kept" },
      decisionSessionReference({ sessionId: "fixture-session", sessionPath, callId: "kept", timestamp: at(60) }));
  });

  after(async () => {
    process.env.HOME = saved.HOME;
    if (saved.PI === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.PI;
    if (saved.LOG === undefined) delete process.env.LEFTOVERS_NETWORK_LOG; else process.env.LEFTOVERS_NETWORK_LOG = saved.LOG;
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("safety: noninteractive lockout lists without prompting or changing packages in print, JSON and RPC", async () => {
    const snapshot = await installed(p1);
    for (const mode of ["print", "json", "rpc"] as const) {
      const cli = command(mode);
      for (const args of ["", "all", "kept", "list"]) await cli.run(args);
      const output = (mode === "rpc" ? cli.notes : cli.stderr).join("\n");
      assert.match(output, /leftovers-fixture-a@1\.0\.0/);
      assert.match(output, /npm leftovers-fixture-kept/);
      assert.equal(cli.prompts.length, 0);
    }
    assert.deepEqual(await installed(p1), snapshot);
  });

  it("safety: per-item consent, revalidation and no sudo in a TUI review", async () => {
    const tui = command("tui", async (title, options) => {
      const name = /npm (leftovers-fixture-[a-z]+)@/.exec(title.split("\n")[0])?.[1];
      if (name === "leftovers-fixture-changed") {
        assert.ok(options.includes("Remove"));
        await rm(join(modules(p1), name), { recursive: true });
        install(p1, [name]); // replaced at the same version after the plan was shown
        return "Remove";
      }
      if (name === target) {
        assert.match(title, /If you choose Remove, this exact command will run \(no shell\):\n  .*--offline --ignore-scripts .*uninstall -- leftovers-fixture-a$/m);
        return "Remove";
      }
      if (name === "leftovers-fixture-sudo") {
        assert.ok(!options.includes("Remove"));
        assert.match(title, /sudo npm install --global/);
        return options[0];
      }
      if (name === "leftovers-fixture-branch") return options[0]; // Enter: Skip for now is the default
      assert.fail(`unexpected review item: ${title.split("\n")[0]}`);
    });
    await tui.run("");
    assert.deepEqual(tui.prompts.map(({ title }) => /npm (leftovers-fixture-[a-z]+)/.exec(title)?.[1]),
      ["leftovers-fixture-changed", target, "leftovers-fixture-branch", "leftovers-fixture-sudo"]);
    assert.ok(tui.notes.some((text) => /changed or could not be verified/.test(text)));
    assert.match(tui.notes.at(-1)!, /Review complete: 1 removed, 0 kept, 2 skipped, 1 failed, 0 unverified/);
    assert.doesNotMatch(JSON.stringify(tui.prompts), /fixture-secret|TOKEN|leftovers-fixture-(failed|user|kept|old|unrelated)/);
    const decisions = await tui.state.read();
    assert.ok(decisions.status === "ok");
    assert.equal(decisions.state.entries.find(({ identity }) => identity.normalizedName === target)?.removals.length, 1);
  });

  it("only the approved fixture disappeared; the other prefix and unrelated packages are unchanged", async () => {
    assert.deepEqual(await installed(p1), names.filter((name) => name !== target).sort());
    assert.deepEqual(await installed(p2), [target]);
  });

  it("safety: all visibility shows Probably yours only on request; refreshed mtimes are not ownership", async () => {
    const titles: string[] = [];
    const all = command("tui", (title, options) => { titles.push(title); return options[0]; });
    await all.run("all");
    assert.ok(titles.some((title) => /leftovers-fixture-old@1\.0\.0/.test(title) && /Confidence: Probably yours/.test(title)));
    const changed = titles.find((title) => title.includes("leftovers-fixture-changed"));
    assert.match(changed ?? "", /not proof of ownership/);
    const rescan = command("print");
    await rescan.run("list");
    const output = rescan.stderr.join("\n");
    assert.match(output, /1 gone/);
    assert.doesNotMatch(output, /npm leftovers-fixture-a@/);
    assert.match(output, /Probably-yours installs are not shown/);
  });

  it("safety: argv validation and no shell; lifecycle scripts and injected commands never ran", () => {
    assert.equal(existsSync(sentinel), false, "an npm lifecycle script ran");
    assert.equal(existsSync(injected), false, "transcript text was executed");
  });

  it("safety: read-only sessions", async () => {
    assert.deepEqual(await readFile(sessionPath), sessionBytes);
    assert.equal((await stat(sessionPath)).mtimeMs, sessionMtime);
  });

  it("safety: no telemetry or network; the isolation guard is active and was never triggered", () => {
    const probe = spawnSync(process.execPath, ["--import", guard, "-e", "require('node:net').connect(9, '127.0.0.1')"], {
      encoding: "utf8", env: { LEFTOVERS_NETWORK_LOG: join(root, "self-test.log"), PATH: "" },
    });
    assert.notEqual(probe.status, 0);
    assert.match(probe.stderr, /Network access is disabled/);
    assert.equal(existsSync(networkLog), false, "network access was attempted");
  });

  it("safety: no registered LLM tool", () => {
    const used: string[] = [];
    piLeftovers(new Proxy({}, { get: (_target, key) => (...args: unknown[]) => { used.push(String(key)); void args; } }) as ExtensionAPI);
    assert.deepEqual(used, ["registerCommand"]);
  });
});
