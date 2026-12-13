import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import { createUvAdapter, defaultUvHome, detectUv, parseUvToolList, uvProbeDefinitions, uvUninstallArgs, type UvHome } from "../src/managers/uv.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const fixtures = new URL("./fixtures/uv/0.13.15/", import.meta.url);
const executable = "/fixture/uv/bin/uv";
const executableStamp = "e".repeat(64);
const [recordedList, recordedDir, recordedBin] = await Promise.all(["tool-list.txt", "tool-dir.txt", "tool-bin-dir.txt"]
  .map((name) => readFile(new URL(name, fixtures), "utf8")));

async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-uv-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeHome(base: string, tools: string[]): Promise<UvHome> {
  const home = { toolDir: join(base, "tools"), binDir: join(base, "bin") };
  await mkdir(home.binDir, { recursive: true });
  for (const tool of tools) await mkdir(join(home.toolDir, tool), { recursive: true });
  return home;
}

/** Replays recorded uv output; the recorded `/fixture/uv` prefix is mapped to the temporary home. */
function reply(base: string, request: ProbeRequest, overrides: { list?: string; dir?: string; bin?: string } = {}): ProbeResult {
  const fix = (text: string) => text.replaceAll("/fixture/uv", base);
  const stdout = request.id === "uv.tool-list" ? overrides.list ?? fix(recordedList) : request.id === "uv.tool-dir" ? overrides.dir ?? fix(recordedDir)
    : request.id === "uv.tool-bin-dir" ? overrides.bin ?? fix(recordedBin) : undefined;
  return stdout === undefined || request.parameters.length ? { status: "unknown", reason: "unsafe" } : { status: "ok", executable, executableStamp, stdout };
}

function replies(base: string, overrides: Parameters<typeof reply>[2] = {}): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return { calls, async run(request) { calls.push(request); return reply(base, request, overrides); } };
}

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c", timestamp: Date.now() - 60_000,
    result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectUv).map((item) => scope ? { ...item, identity: { manager: "uv", scope, normalizedName: item.normalizedName } } : item);
}

// ---- shared adapter suite ---------------------------------------------------
let conformanceBase = "/fixture/uv-conformance-unset";
adapterConformance({
  adapter: createUvAdapter({ home: () => ({ toolDir: join(conformanceBase, "tools"), binDir: join(conformanceBase, "bin") }) }),
  installed: ["black", "pycowsay"],
  matching: ["uv tool install black", "uv tool install black==24.10.0", "uv tool install --python 3.12 --with six Pycowsay", "uv tool install --from black==24.10.0 black"],
  rejected: ["uv pip install black", "uv tool run black", "uvx black", "uv tool upgrade black", "uv tool uninstall black", "uv tool install",
    "uv tool install --editable ./x", "uv tool install ./local", "uv tool install git+https://example.invalid/r", "uv tool install --bogus black",
    "uv tool install black pycowsay", "uv tool install $(id)", "echo uv tool install black", "uv tool install --from other black"],
  async fixture() {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-uv-conformance-")));
    conformanceBase = base;
    await makeHome(base, ["black", "pycowsay"]);
    return { respond: (request): ProbeResult => reply(base, request), cleanup: () => rm(base, { recursive: true, force: true }) };
  },
});

// ---- detection ---------------------------------------------------------------
test("detects literal uv tool install with versions, --with, --python and --from, and nothing else", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, requestedVersion, manualOnly }) =>
    [normalizedName, requestedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows("uv tool install Black"), [["black", "Black", undefined, false]]);
  assert.deepEqual(rows("uv tool install 'black==24.10.0'"), [["black", "black", "24.10.0", false]]);
  assert.deepEqual(rows("uv tool install black@24.10.0"), [["black", "black", "24.10.0", false]]);
  assert.deepEqual(rows("uv tool install ruff@latest"), [["ruff", "ruff", undefined, false]]);
  assert.deepEqual(rows("uv tool install 'black>=24,<25'"), [["black", "black", ">=24,<25", false]]);
  assert.deepEqual(rows("uv tool install --python=3.12 --with six --with 'rich>=13' Some_Tool"), [["some-tool", "Some_Tool", undefined, false]]);
  assert.deepEqual(rows("uv tool install --from 'black==24.10.0' black"), [["black", "black", "24.10.0", false]]);
  assert.deepEqual(rows("uv tool install --from=black --force --python 3.12 Black"), [["black", "Black", undefined, false]]);
  // The primary package only: dependencies and executable aliases are never evidence.
  assert.deepEqual(rows("uv tool install --with six pycowsay").map((row) => row[0]), ["pycowsay"]);
  for (const risky of ["uv tool install --index-url https://example.invalid/simple black", "uv tool install --no-index black",
    "UV_TOOL_DIR=/opt/uv uv tool install black", "UV_TOOL_BIN_DIR=/opt/bin uv tool install black", "export UV_TOOL_DIR=/opt/uv; uv tool install black",
    "XDG_DATA_HOME=/opt uv tool install black", "sudo uv tool install black", "false && uv tool install black; true"]) {
    assert.deepEqual(rows(risky).map((row) => row[3]), [true], risky);
  }
  for (const ignored of [
    "uv pip install black", "uv pip install --system black", "uv tool run black", "uvx black", "uv tool install", "uv tool install --from black blackd",
    "uv tool install --from black==1 black==2", "uv tool install --from git+https://example.invalid/r.git black", "uv tool install --from ./local black",
    "uv tool install --from black --from black black", "uv tool install ./pkg", "uv tool install git+https://example.invalid/r", "uv tool install black@https://x",
    "uv tool install -e .", "uv tool install --with-requirements r.txt black", "uv tool install --constraints c.txt black", "uv tool install --directory /x black",
    "uv tool install --bogus black", "uv tool install black ruff", "uv tool install 'black;'", "uv tool install $HOME/x",
  ]) assert.deepEqual(rows(ignored), [], ignored);
});

// ---- parsing and probes ---------------------------------------------------------
test("parses recorded uv 0.13.15 output with multiple executables and rejects anything unexpected", () => {
  const rows = parseUvToolList(recordedList)!;
  assert.deepEqual([...rows.values()], [
    { name: "black", version: "24.10.0", executables: ["black", "blackd"] }, { name: "pycowsay", version: "0.0.0.2", executables: ["pycowsay"] },
  ]);
  assert.equal(parseUvToolList("")?.size, 0);
  for (const bad of ["black\n", "black v1\n- a\nblack v2\n", "- orphan\n", "black v1\n  - indented\n", "black v1 [with: six]\n- black\n", "black v1\n- \n"]) {
    assert.equal(parseUvToolList(bad), undefined, JSON.stringify(bad));
  }
});

test("probes are fixed, offline and read-only; they never carry parameters or any uv pip, install or sync verbs", () => {
  const definitions = uvProbeDefinitions();
  assert.deepEqual(definitions.map(({ id }) => id), ["uv.tool-list", "uv.tool-dir", "uv.tool-bin-dir"]);
  for (const definition of definitions) {
    assert.ok(definition.offline && definition.program === "uv");
    assert.equal(definition.args(["extra"]), undefined);
    const args = definition.args([])!;
    for (const flag of ["--offline", "--no-python-downloads", "--no-config"]) assert.ok(args.includes(flag), flag);
    assert.ok(args.includes("tool") && !args.some((arg) => ["install", "pip", "sync", "run", "uninstall", "upgrade"].includes(arg)));
  }
});

test("tool home comes from Pi's environment only; relative, unnormalized or spaced paths are unknown", () => {
  assert.deepEqual(defaultUvHome({ HOME: "/home/u" }), { toolDir: "/home/u/.local/share/uv/tools", binDir: "/home/u/.local/bin" });
  assert.deepEqual(defaultUvHome({ HOME: "/home/u", XDG_DATA_HOME: "/data", XDG_BIN_HOME: "/xbin" }), { toolDir: "/data/uv/tools", binDir: "/xbin" });
  assert.deepEqual(defaultUvHome({ HOME: "/home/u", UV_TOOL_DIR: "/opt/t", UV_TOOL_BIN_DIR: "/opt/b" }), { toolDir: "/opt/t", binDir: "/opt/b" });
  for (const env of [{ HOME: "/h", UV_TOOL_DIR: "rel/tools" }, { HOME: "/h", UV_TOOL_BIN_DIR: "/a/../b" }, { HOME: "/h", UV_TOOL_DIR: "/with space/t" }]) {
    assert.ok("reason" in defaultUvHome(env), JSON.stringify(env));
  }
});

// ---- inventory ------------------------------------------------------------------
test("real captured listing: version, home, folder mtime, multiple executables, and a missing tool is absent only with no folder", async (t) => {
  const base = await temp(t);
  const home = await makeHome(base, ["black", "pycowsay"]);
  await utimes(join(home.toolDir, "black"), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  const uv = createUvAdapter({ home: () => home });
  const probe = replies(base);
  const result = await uv.inspectCurrent(["black", "pycowsay", "missing-tool"], probe);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(result.scope, home.toolDir);
  assert.equal(probe.calls.length, 3, "constant number of probes");
  const [black, cow, missing] = result.inspections;
  assert.ok(black.status === "installed" && black.fingerprint.version === "24.10.0" && black.installedAt === 1_700_000_000_000);
  assert.ok(black.status === "installed" && black.fingerprint.immutableId === `uv-tool|${home.binDir}|black,blackd` && black.fingerprint.location === join(home.toolDir, "black"));
  assert.ok(cow.status === "installed" && cow.fingerprint.version === "0.0.0.2");
  assert.equal(missing.status, "absent");

  // An executable alias is not a tool name: `blackd` belongs to black.
  const alias = await uv.inspectCurrent(["blackd"], probe);
  assert.ok(alias.status === "ok" && alias.inspections[0].status === "absent");

  // A folder uv did not list (for example a malformed receipt) can never be called absent.
  await mkdir(join(home.toolDir, "broken-tool"));
  const broken = await uv.inspectCurrent(["broken-tool"], probe);
  assert.ok(broken.status === "ok" && broken.inspections[0].status === "unknown");
  // Listed but the folder is gone or linked: unknown.
  await rm(join(home.toolDir, "pycowsay"), { recursive: true });
  await symlink(join(home.toolDir, "black"), join(home.toolDir, "pycowsay"));
  const linked = await uv.inspectCurrent(["pycowsay", "black"], probe);
  assert.ok(linked.status === "ok" && linked.inspections[0].status === "unknown" && linked.inspections[1].status === "installed");
  await rm(join(home.toolDir, "pycowsay"));
  const gone = await uv.inspectCurrent(["pycowsay"], probe);
  assert.ok(gone.status === "ok" && gone.inspections[0].status === "unknown");
});

test("a changed or mismatched tool home, bad output or failed probes are unknown, never absent", async (t) => {
  const base = await temp(t);
  const home = await makeHome(base, ["black"]);
  const uv = createUvAdapter({ home: () => home });
  const other = join(base, "elsewhere");
  for (const overrides of [{ dir: `${other}/tools\n` }, { bin: `${other}/bin\n` }, { list: "not a listing\n" }, { dir: "relative\n" }]) {
    const result = await uv.inspectCurrent(["black", "missing-tool"], replies(base, overrides));
    assert.equal(result.status, "unknown", JSON.stringify(overrides));
  }
  const unresolved = await createUvAdapter({ home: () => ({ reason: "custom" }) }).inspectCurrent(["black"], replies(base));
  assert.deepEqual(unresolved, { status: "unknown", reason: "custom" });

  const result = await uv.inspectCurrent(["black"], replies(base));
  assert.ok(result.status === "ok" && result.inspections[0].status === "installed");
  if (result.status !== "ok" || result.inspections[0].status !== "installed") return;
  const { fingerprint } = result.inspections[0];
  // Revalidation after the tool home moved (UV_TOOL_DIR or XDG_DATA_HOME changed) must not match.
  const moved = await makeHome(join(base, "moved"), ["black"]);
  const revalidated = await createUvAdapter({ home: () => moved }).revalidate(fingerprint, replies(join(base, "moved")));
  assert.equal(revalidated.status, "unknown");
  const rebinned = await createUvAdapter({ home: () => ({ ...home, binDir: join(base, "bin2") }) }).revalidate(fingerprint, replies(base, { bin: `${base}/bin2\n` }));
  assert.equal(rebinned.status, "unknown");
  // The same home with a replaced tool folder is not the reviewed installation.
  await rm(join(home.toolDir, "black"), { recursive: true });
  await mkdir(join(home.toolDir, "black"));
  assert.equal((await uv.revalidate(fingerprint, replies(base))).status, "unknown");
});

// ---- planning ---------------------------------------------------------------------
test("plans uv tool uninstall only for verified evidence; ranges, mismatches, sources and custom homes stay manual", async (t) => {
  const base = await temp(t);
  const home = await makeHome(base, ["black", "pycowsay"]);
  const uv = createUvAdapter({ home: () => home });
  const result = await uv.inspectCurrent(["black", "pycowsay"], replies(base));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [black] = result.inspections as Extract<Inspection, { status: "installed" }>[];
  for (const command of ["uv tool install black", "uv tool install black==24.10.0", "uv tool install --from black==24.10.0 --python 3.12 --with six black", "uv tool install black@24.10.0"]) {
    assert.deepEqual(planRemoval(uv, evidence(command, result.scope)[0], black), { kind: "argv", executable, args: uvUninstallArgs("black") }, command);
  }
  assert.deepEqual(uvUninstallArgs("black").slice(-4), ["tool", "uninstall", "--", "black"]);
  for (const command of ["uv tool install black==1.0.0", "uv tool install 'black>=24'", "uv tool install --index-url https://example.invalid/simple black",
    "UV_TOOL_DIR=/opt/uv uv tool install black", "sudo uv tool install black"]) {
    assert.equal(planRemoval(uv, evidence(command, result.scope)[0], black).kind, "manual", command);
  }
  // Evidence for another package never plans removal of this tool.
  assert.equal(planRemoval(uv, evidence("uv tool install pycowsay", result.scope)[0], black).kind, "manual");
});

// ---- removal ------------------------------------------------------------------------
test("TUI removal runs the pinned fake uv once with the reviewed tool home, then verifies absence", async (t) => {
  const base = await temp(t);
  const dirs = { toolDir: join(base, "uvhome", "tools"), binDir: join(base, "uvhome", "bin") };
  await mkdir(join(dirs.toolDir, "black"), { recursive: true });
  await mkdir(join(dirs.toolDir, "pycowsay"), { recursive: true });
  await mkdir(dirs.binDir, { recursive: true });
  const prefix = join(base, "prefix");
  const log = join(base, "invocation.log");
  const listFile = join(base, "list.txt");
  await writeFile(listFile, "black v24.10.0\n- black\n- blackd\npycowsay v0.0.0.2\n- pycowsay\n");
  await mkdir(join(prefix, "bin"), { recursive: true });
  await writeFile(join(prefix, "bin", "uv"), `#!/bin/sh
case "$*" in
  *"tool dir --bin") /usr/bin/printf '%s\\n' "$UV_TOOL_BIN_DIR"; exit 0;;
  *"tool dir") /usr/bin/printf '%s\\n' "$UV_TOOL_DIR"; exit 0;;
  *"tool list") /bin/cat '${listFile}'; exit 0;;
  *"tool uninstall -- black")
    /usr/bin/printf '%s\\n' "$@" "dir=$UV_TOOL_DIR" "bin=$UV_TOOL_BIN_DIR" "offline=$UV_OFFLINE" "downloads=$UV_PYTHON_DOWNLOADS" "home=$HOME" > '${log}'
    /bin/rm -r "$UV_TOOL_DIR/black" && /usr/bin/printf 'pycowsay v0.0.0.2\\n- pycowsay\\n' > '${listFile}'
    exit $?;;
esac
exit 5
`, { mode: 0o755 });
  await chmod(join(prefix, "bin", "uv"), 0o755);
  const runtime = async () => ({ trustedRoots: [prefix], binDirectories: [join(prefix, "bin")],
    extraEnv: { UV_TOOL_DIR: dirs.toolDir, UV_TOOL_BIN_DIR: dirs.binDir, UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never" } });
  const uv = createUvAdapter({ home: () => dirs, runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: uv.probeDefinitions() });
  const result = await uv.inspectCurrent(["black", "pycowsay"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  await mkdir(join(base, "agent"));
  const state = createDecisionStore({ agentDir: join(base, "agent") });
  // A different tool home than the reviewed one never gets an executor.
  assert.equal(await createUvAdapter({ home: () => ({ ...dirs, toolDir: join(base, "other") }), runtime }).createExecutor!(inspection.fingerprint, state), undefined);
  const executor = await uv.createExecutor!(inspection.fingerprint, state);
  assert.ok(executor);
  for (const command of ["sudo uv tool install black", "UV_TOOL_DIR=/x uv tool install black", "uv tool install black==9.9.9"]) {
    const [item] = evidence(command, result.scope);
    assert.equal((await executor.prepare({ mode: "tui", evidence: item, inspection })).status, "blocked", command);
  }
  const [item] = evidence("uv tool install black", result.scope);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.equal(prepared.proposal.plan.kind, "argv");
  if (prepared.proposal.plan.kind !== "argv") return;
  assert.deepEqual(prepared.proposal.plan.args, uvUninstallArgs("black"));
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }), { status: "removed", historyRecorded: true });
  const logged = (await readFile(log, "utf8")).trimEnd().split("\n");
  assert.deepEqual(logged.slice(0, uvUninstallArgs("black").length), uvUninstallArgs("black"));
  assert.deepEqual(logged.slice(-5, -1), [`dir=${dirs.toolDir}`, `bin=${dirs.binDir}`, "offline=1", "downloads=never"]);
  assert.notEqual(logged.at(-1), `home=${process.env.HOME}`, "the real home must not leak into the probe environment");
  await assert.rejects(stat(join(dirs.toolDir, "black")), { code: "ENOENT" });
  await stat(join(dirs.toolDir, "pycowsay"));
});
