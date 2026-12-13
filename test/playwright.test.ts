import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import { managerAdapters } from "../src/managers/index.ts";
import {
  createPlaywrightAdapter, defaultPlaywrightRoot, detectPlaywright, playwrightAdapter, systemListRuntime, type PlaywrightRoot,
} from "../src/managers/playwright.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const executable = "/bin/ls";
const executableStamp = "d".repeat(64);
type Revision = string | { dir: string; files?: Record<string, string>; complete?: boolean };

async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-playwright-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A synthetic cache in Playwright's observed layout (see test/fixtures/playwright/1.65.1/README.md). */
async function makeCache(root: string, revisions: Revision[], clients = 0): Promise<void> {
  await mkdir(root, { recursive: true });
  for (const item of revisions) {
    const { dir, files = {}, complete = true } = typeof item === "string" ? { dir: item } : item;
    await mkdir(join(root, dir), { recursive: true });
    if (complete) await writeFile(join(root, dir, "INSTALLATION_COMPLETE"), "");
    await writeFile(join(root, dir, "DEPENDENCIES_VALIDATED"), "");
    await writeFile(join(root, dir, "payload.bin"), dir);
    for (const [name, content] of Object.entries(files)) await writeFile(join(root, dir, name), content);
  }
  if (clients) {
    await mkdir(join(root, ".links"), { recursive: true });
    for (let i = 0; i < clients; i++) await writeFile(join(root, ".links", `${String(i).repeat(40)}`), `/fixture/project${i}/node_modules/playwright-core`);
  }
}

const fakeLs = (): ReadOnlyProbe => ({ async run({ id, parameters }): Promise<ProbeResult> {
  if (id !== "playwright.ls") return { status: "unknown", reason: "unsafe" };
  try { return { status: "ok", executable, executableStamp, stdout: readdirSync(parameters[0]).map((name) => `${name}\n`).join("") }; }
  catch { return { status: "unknown", reason: "failed" }; }
} });

const adapterAt = (root: string, overridden = false) => createPlaywrightAdapter({ root: () => ({ root, overridden }) });

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c", timestamp: Date.now() - 60_000,
    result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectPlaywright)
    .map((item) => scope ? { ...item, identity: { manager: "playwright", scope, normalizedName: item.normalizedName } } : item);
}

async function inspect(root: string, names: string[], overridden = false) {
  const result = await adapterAt(root, overridden).inspectCurrent(names, fakeLs());
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  return result.status === "ok" ? result.inspections : [];
}

async function planFor(root: string, name: string, command = `npx playwright install ${name}`) {
  const [item] = await inspect(root, [name]);
  assert.equal(item.status, "installed");
  if (item.status !== "installed") throw new Error("not installed");
  return { item, plan: planRemoval(adapterAt(root), evidence(command, root)[0], item) };
}

// ---- shared adapter suite -------------------------------------------------------
// An existing cache, so a failing probe (not a missing directory) is what the "unknown, never absent" check exercises.
const initialBase = realpathSync(mkdtempSync(join(tmpdir(), "pi-leftovers-playwright-initial-")));
mkdirSync(join(initialBase, "ms-playwright", "firefox-1572"), { recursive: true });
process.once("exit", () => rmSync(initialBase, { recursive: true, force: true }));
let conformanceRoot = join(initialBase, "ms-playwright");
adapterConformance({
  adapter: createPlaywrightAdapter({ root: () => ({ root: conformanceRoot, overridden: false }) }),
  installed: ["firefox", "ffmpeg"],
  matching: ["npx playwright install firefox", "playwright install ffmpeg", "npx -y playwright install firefox ffmpeg", "playwright install", "npx playwright install --with-deps firefox"],
  rejected: ["playwright test", "npx playwright install nonsense", "npx playwright install --bogus", "npx playwright install-deps", "echo playwright install firefox",
    "playwright install $(id)", "npx --package x playwright install firefox", "playwright install --dry-run firefox", "playwright install 'a;b'"],
  async fixture() {
    const dir = join(await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-playwright-conformance-"))), "ms-playwright");
    conformanceRoot = dir;
    await makeCache(dir, ["firefox-1572", "ffmpeg-1013", "webkit-2388"]);
    return { respond: (request) => fakeLs().run(request) as unknown as ProbeResult, cleanup: async () => { conformanceRoot = join(initialBase, "ms-playwright"); await rm(join(dir, ".."), { recursive: true, force: true }); } };
  },
});

test("registered once, in id order", () => {
  assert.ok(managerAdapters.includes(playwrightAdapter));
});

// ---- detection -----------------------------------------------------------------------
test("detects npx and direct installs; sudo, --with-deps, env overrides and no-argument installs are manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, manualOnly }) => [normalizedName, manualOnly]);
  assert.deepEqual(rows("npx playwright install chromium"), [["chromium", false]]);
  assert.deepEqual(rows("playwright install firefox webkit"), [["firefox", false], ["webkit", false]]);
  assert.deepEqual(rows("npx -y playwright install chromium-headless-shell ffmpeg"), [["chromium-headless-shell", false], ["ffmpeg", false]]);
  assert.deepEqual(rows("npx --yes playwright install --force webkit"), [["webkit", false]]);
  assert.deepEqual(rows("playwright install"), [["default", true]]);
  for (const risky of ["sudo npx playwright install chromium", "npx playwright install --with-deps chromium", "PLAYWRIGHT_BROWSERS_PATH=/opt/pw playwright install chromium",
    "false && playwright install chromium; true"]) assert.deepEqual(rows(risky).map((row) => row[1]), [true], risky);
  for (const ignored of ["playwright install $B", "playwright install chrome", "npx playwright install --unknown chromium", "npx playwright@1.2.3 install chromium",
    "playwright install chromium extra"]) assert.deepEqual(rows(ignored), [], ignored);
});

// ---- cache location ---------------------------------------------------------------------
test("default caches follow macOS and Linux layouts; explicit paths must be absolute and not project-local", () => {
  assert.deepEqual(defaultPlaywrightRoot({}, "darwin", "/Users/fx"), { root: "/Users/fx/Library/Caches/ms-playwright", overridden: false });
  assert.deepEqual(defaultPlaywrightRoot({}, "linux", "/home/fx"), { root: "/home/fx/.cache/ms-playwright", overridden: false });
  assert.deepEqual(defaultPlaywrightRoot({ XDG_CACHE_HOME: "/xdg" }, "linux", "/home/fx"), { root: "/xdg/ms-playwright", overridden: false });
  assert.deepEqual(defaultPlaywrightRoot({ XDG_CACHE_HOME: "relative" }, "linux", "/home/fx"), { root: "/home/fx/.cache/ms-playwright", overridden: false });
  assert.deepEqual(defaultPlaywrightRoot({ PLAYWRIGHT_BROWSERS_PATH: "/opt/pw" }, "linux", "/home/fx"), { root: "/opt/pw", overridden: true });
  for (const value of ["0", "pw", "./pw", "/work/app/node_modules/playwright-core/.local-browsers", "/opt/../pw"]) {
    assert.ok("reason" in (defaultPlaywrightRoot({ PLAYWRIGHT_BROWSERS_PATH: value }, "linux", "/home/fx") as PlaywrightRoot), value);
  }
  assert.ok("reason" in defaultPlaywrightRoot({}, "win32", "C:\\fx"));
});

// ---- inspection and plans ----------------------------------------------------------------------
test("macOS and Linux layouts: browser and revision are separate; mtime is the timestamp; siblings are not mistaken", async (t) => {
  for (const layout of [["Library", "Caches", "ms-playwright"], [".cache", "ms-playwright"]]) {
    const root = join(await temp(t), ...layout);
    await makeCache(root, ["chromium-1255", "chromium_headless_shell-1255", "firefox-1572", "ffmpeg-1013", "webkit-2388"], 1);
    const when = new Date("2026-01-02T03:04:05Z");
    await utimes(join(root, "firefox-1572"), when, when);
    const [firefox, headless, chromium, missing, def] = await inspect(root, ["firefox", "chromium-headless-shell", "chromium", "firefox-beta", "default"]);
    assert.ok(firefox.status === "installed");
    assert.equal(firefox.fingerprint.normalizedName, "firefox");
    assert.equal(firefox.fingerprint.version, "1572");
    assert.equal(firefox.fingerprint.immutableId, "firefox-1572");
    assert.equal(firefox.fingerprint.location, join(root, "firefox-1572"));
    assert.equal(firefox.installedAt, when.getTime());
    assert.ok(headless.status === "installed" && headless.fingerprint.immutableId === "chromium_headless_shell-1255");
    assert.ok(chromium.status === "installed" && chromium.fingerprint.immutableId === "chromium-1255");
    assert.equal(missing.status, "absent");
    assert.equal(def.status, "unknown");
  }
});

test("a single client marker still gives an unshared revision a filesystem plan; none and one are equivalent", async (t) => {
  for (const clients of [0, 1]) {
    const root = join(await temp(t), "ms-playwright");
    await makeCache(root, ["firefox-1572", "webkit-2388"], clients);
    const { item, plan } = await planFor(root, "firefox");
    assert.equal(plan.kind, "file");
    if (plan.kind !== "file") return;
    assert.equal(plan.root, root);
    assert.deepEqual(plan.targets.map((target) => [target.relativePath, target.kind]), [["firefox-1572", "directory"]]);
    assert.deepEqual({ kind: "file", ...item.fingerprint.filesystem }, plan);
  }
});

test("multiple revisions of one browser, shared clients, links, strays and incomplete installs all stay manual", async (t) => {
  const cases: Record<string, (root: string) => Promise<void>> = {
    shared: async (root) => makeCache(root, ["firefox-1572"], 2),
    mixed: async (root) => { await makeCache(root, ["firefox-1572"]); await mkdir(join(root, "other-tool")); },
    incomplete: async (root) => makeCache(root, [{ dir: "firefox-1572", complete: false }]),
    "internal symlink": async (root) => { await makeCache(root, ["firefox-1572"]); await symlink("payload.bin", join(root, "firefox-1572", "alias")); },
    "hard link": async (root) => { await makeCache(root, ["firefox-1572"]); await link(join(root, "firefox-1572", "payload.bin"), join(root, "firefox-1572", "again")); },
    "linked revision": async (root) => { await makeCache(root, ["webkit-2388"]); await symlink(join(root, "webkit-2388"), join(root, "firefox-1572")); },
    "linked .links": async (root) => {
      await makeCache(root, ["firefox-1572"]); await mkdir(join(root, "..", "elsewhere"));
      await symlink(join(root, "..", "elsewhere"), join(root, ".links"));
    },
  };
  for (const [label, build] of Object.entries(cases)) {
    const root = join(await temp(t), "ms-playwright");
    await build(root);
    const { plan } = await planFor(root, "firefox");
    assert.equal(plan.kind, "manual", label);
    assert.ok(await stat(join(root, "firefox-1572")).then(() => true, () => true));
  }
  const root = join(await temp(t), "ms-playwright");
  await makeCache(root, ["chromium-1200", "chromium-1255", "firefox-1572"]);
  const [chromium, firefox] = await inspect(root, ["chromium", "firefox"]);
  assert.equal(chromium.status, "unknown");
  assert.equal(firefox.status, "installed");
});

test("no-argument installs and risky evidence never plan removal, even for an unshared revision", async (t) => {
  const root = join(await temp(t), "ms-playwright");
  await makeCache(root, ["firefox-1572"]);
  const [item] = await inspect(root, ["firefox"]);
  assert.ok(item.status === "installed");
  const adapter = adapterAt(root);
  for (const command of ["playwright install", "sudo playwright install firefox", "playwright install --with-deps firefox",
    "PLAYWRIGHT_BROWSERS_PATH=/x playwright install firefox", "playwright install webkit"]) {
    for (const found of evidence(command, root)) assert.notEqual(planRemoval(adapter, { ...found, normalizedName: "firefox", identity: { manager: "playwright", scope: root, normalizedName: "firefox" } }, item).kind, "file", command);
  }
});

test("symlinked cache roots, missing caches, explicit paths and failed listings are never reported as absent", async (t) => {
  const base = await temp(t);
  const real = join(base, "real");
  await makeCache(real, ["firefox-1572"]);
  await symlink(real, join(base, "cache-link"));
  assert.equal((await adapterAt(join(base, "cache-link")).inspectCurrent(["firefox"], fakeLs())).status, "unknown");
  assert.equal((await inspect(join(base, "none"), ["firefox"]))[0].status, "absent");
  assert.equal((await inspect(join(base, "none"), ["firefox"], true))[0].status, "unknown");
  assert.equal((await inspect(real, ["webkit"], true))[0].status, "unknown");
  const failing: ReadOnlyProbe = { async run() { return { status: "unknown", reason: "unavailable" }; } };
  assert.equal((await adapterAt(real).inspectCurrent(["firefox"], failing)).status, "unknown");
  assert.equal((await createPlaywrightAdapter({ root: () => ({ reason: "project-local" }) }).inspectCurrent(["firefox"], fakeLs())).status, "unknown");
});

// ---- removal ---------------------------------------------------------------------------------------
test("TUI removal deletes exactly one proven revision with the real constrained executor; siblings and .links survive", async (t) => {
  const base = await temp(t);
  const root = join(base, "Library", "Caches", "ms-playwright");
  await makeCache(root, [{ dir: "firefox-1572", files: { "nested.txt": "x" } }, "firefox-beta-1400", "chromium-1200", "chromium-1255", "webkit-2388", "ffmpeg-1013"], 1);
  await mkdir(join(root, "firefox-1572", "deep"));
  await writeFile(join(root, "firefox-1572", "deep", "bin"), "x");
  const adapter = adapterAt(root);
  const runtime = await systemListRuntime();
  assert.ok(runtime);
  const probe = createInventoryProbe({ ...runtime, definitions: adapter.probeDefinitions() });
  const result = await adapter.inspectCurrent(["firefox", "ffmpeg"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  await mkdir(join(base, "agent"));
  const executor = await adapter.createExecutor!(inspection.fingerprint, createDecisionStore({ agentDir: join(base, "agent") }));
  assert.ok(executor);
  const [item] = evidence("npx playwright install firefox", root);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  assert.equal((await executor.prepare({ mode: "tui", evidence: evidence("sudo npx playwright install firefox", root)[0], inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;

  // A new client registering after review makes the revision possibly shared: nothing is removed.
  await writeFile(join(root, ".links", "f".repeat(40)), "/fixture/other/playwright-core");
  assert.equal((await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal })).status, "blocked");
  await stat(join(root, "firefox-1572", "deep", "bin"));
  await rm(join(root, ".links", "f".repeat(40)));

  const again = await executor.prepare({ mode: "tui", evidence: item, inspection: (await adapter.revalidate(inspection.fingerprint, probe)) as typeof inspection });
  assert.equal(again.status, "ready");
  if (again.status !== "ready") return;
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: again.proposal }), { status: "removed", historyRecorded: true });
  await assert.rejects(stat(join(root, "firefox-1572")), { code: "ENOENT" });
  for (const survivor of ["firefox-beta-1400", "chromium-1200", "chromium-1255", "webkit-2388", "ffmpeg-1013"]) {
    assert.equal(await readFile(join(root, survivor, "payload.bin"), "utf8"), survivor);
  }
  assert.equal(readdirSync(join(root, ".links")).length, 1);
  assert.equal((await inspect(root, ["firefox"]))[0].status, "absent");
});
