import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import { cargoUninstallArgs, createCargoAdapter, detectCargo, parseCargoList } from "../src/managers/cargo.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { scanLeftovers } from "../src/list.ts";
import { reviewLeftovers } from "../src/review.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const registry = "registry+https://github.com/rust-lang/crates.io-index";
const executable = "/fixture/rust/toolchain/bin/cargo";
const executableStamp = "c".repeat(64);
type Crate = { name: string; version: string; bins: string[]; source?: string };

function listing(crates: Crate[]): string {
  return crates.map(({ name, version, bins, source }) => {
    const origin = source?.startsWith("path+file://") ? ` (${source.slice("path+file://".length)})` : source ? ` (${source})` : "";
    return [`${name} v${version}${origin}:`, ...bins.map((bin) => `    ${bin}`)].join("\n");
  }).join("\n") + (crates.length ? "\n" : "");
}

async function makeRoot(dir: string, crates: Crate[]): Promise<string> {
  await mkdir(join(dir, "bin"), { recursive: true });
  const installs = Object.fromEntries(crates.map(({ name, version, bins, source }) => [`${name} ${version} (${source ?? registry})`,
    { version_req: null, bins, features: [], all_features: false, no_default_features: false, profile: "release" }]));
  await writeFile(join(dir, ".crates2.json"), JSON.stringify({ installs }));
  for (const { bins } of crates) for (const bin of bins) await writeFile(join(dir, "bin", bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return listing(crates);
}

function replies(lists: Map<string, string>): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return { calls, async run(request) {
    calls.push(request);
    const list = request.id === "cargo.list" ? lists.get(request.parameters[0]) : undefined;
    return list === undefined ? { status: "unknown", reason: "unsafe" } : { status: "ok", executable, executableStamp, stdout: list };
  } };
}

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c", timestamp: Date.now() - 60_000,
    result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectCargo).map((item) => scope ? { ...item, identity: { manager: "cargo", scope, normalizedName: item.normalizedName } } : item);
}

async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-cargo-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("single Cargo item opens its actions directly; piped installs require matching receipt and binary", async (t) => {
  const base = await temp(t);
  const root = join(base, "cargo");
  const list = await makeRoot(root, [{ name: "cowsay", version: "0.14.0", bins: ["cowsay"] }]);
  const cargo = createCargoAdapter({ root: () => ({ root }), runtime: async () => ({ trustedRoots: [base], binDirectories: [base] }) });
  const timestamp = Date.now() - 60_000;
  const command = "cargo install cowsay 2>&1 | tail -20";
  const output = `  Installing ${root}/bin/cowsay\n   Installed package \`cowsay v0.14.0\` (executable \`cowsay\`)\n`;
  await mkdir(join(base, "sessions"));
  for (const [text, cmd, allowed] of [
    [output.split("\n")[1], command.replace("-20", "-1"), true],
    [output.split("\n")[1].replace("0.14.0", "0.15.0"), command.replace("-20", "-1"), false],
    [output, command, true], ["", command, false], [output.replace(root, "/other"), command, false],
    [output.replace("0.14.0", "0.12.0"), command, false], [output, `${command} || true`, false],
    [output.replaceAll("cowsay", "another"), command, false], [output, `sudo ${command}`, false],
  ] as const) {
    const rows = [{ type: "session", id: "s", version: 3, cwd: base },
      { type: "message", message: { role: "assistant", timestamp, content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command: cmd } }] } },
      { type: "message", message: { role: "toolResult", toolCallId: "c", toolName: "bash", timestamp: Date.now() + 1000, isError: false, content: [{ type: "text", text }] } }];
    await writeFile(join(base, "sessions", "test.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const options = { agentDir: base, registry: [cargo], createProbe: () => replies(new Map([[root, list]])) };
    await scanLeftovers(options);
    const report = await scanLeftovers(options);
    assert.equal(report.cacheHits, 1);
    const prompts: string[][] = [];
    await reviewLeftovers(report, { async select(_title, choices) { prompts.push(choices); return undefined; }, notify() {} },
      { state: createDecisionStore({ agentDir: base }), registry: [cargo] }, { overview: true });
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0][0], "Skip for now");
    assert.equal(prompts[0].includes("Remove"), allowed, cmd);
  }
});

// ---- shared adapter suite ---------------------------------------------------
let conformanceRoot = "/fixture/cargo-conformance-unset";
adapterConformance({
  adapter: createCargoAdapter({ root: () => ({ root: conformanceRoot }) }),
  installed: ["fx-reg", "fx-tool"],
  matching: ["cargo install fx-reg", "cargo install --locked fx-reg@2.0.0", "cargo install --force --features cli fx_tool"],
  rejected: ["cargo build", "cargo install --list", "cargo install --path ./local", "cargo install 'a;b'", "cargo install $(id)",
    "echo cargo install fx-reg", "cargo install --no-track fx-reg", "cargo install --bogus fx-reg", "cargo install -Z unstable fx-reg",
    "cargo install --version 1.0.0 a b"],
  async fixture() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-cargo-conformance-")));
    conformanceRoot = dir;
    const list = await makeRoot(dir, [{ name: "fx-reg", version: "2.0.0", bins: ["fx-reg"] }, { name: "fx_tool", version: "0.3.1", bins: ["fx-tool", "fx-tool-helper"] }]);
    return {
      respond: (request): ProbeResult => request.id === "cargo.list" && request.parameters[0] === dir
        ? { status: "ok", executable, executableStamp, stdout: list } : { status: "unknown", reason: "unsafe" },
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  },
});

// ---- detection ---------------------------------------------------------------
test("detects crates.io installs, normalizes names and keeps source or scope changes manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, requestedVersion, manualOnly }) =>
    [normalizedName, requestedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows("cargo install ripgrep"), [["ripgrep", "ripgrep", undefined, false]]);
  assert.deepEqual(rows("cargo install --locked Fx_Tool@1.2.3 bat"), [["fx-tool", "Fx_Tool", "1.2.3", false], ["bat", "bat", undefined, false]]);
  assert.deepEqual(rows("cargo install --version=^14 ripgrep"), [["ripgrep", "ripgrep", "^14", false]]);
  for (const risky of [
    "cargo install --git https://example.invalid/repo.git tool", "cargo install --registry corp tool", "cargo install --root /opt/tools tool",
    "CARGO_HOME=/opt/cargo cargo install tool", "CARGO_INSTALL_ROOT=/opt cargo install tool", "sudo cargo install tool",
    "false && cargo install tool; true",
  ]) assert.deepEqual(rows(risky).map((row) => row[3]), [true], risky);
  for (const ignored of ["cargo install --path .", "cargo install", "cargo install --list", "cargo uninstall tool", "cargo install +nightly tool",
    "cargo install tool@", "cargo install 9tool", "cargo install --config install.root='/x' tool"]) assert.deepEqual(rows(ignored), [], ignored);
});

// ---- inventory ------------------------------------------------------------------
test("real captured path installs: multiple binaries are owned, but path sources never get a runnable plan", async (t) => {
  const root = await temp(t);
  const fixtures = new URL("./fixtures/cargo/1.100.1/", import.meta.url);
  const list = await readFile(new URL("list-path.txt", fixtures), "utf8");
  await writeFile(join(root, ".crates2.json"), await readFile(new URL("crates2-path.json", fixtures)));
  await mkdir(join(root, "bin"));
  for (const bin of ["fx-one", "fx-two", "fx-single"]) await writeFile(join(root, "bin", bin), "", { mode: 0o755 });
  assert.deepEqual([...parseCargoList(list)!.values()].map(({ name, bins }) => [name, bins]), [["fx-multi", ["fx-one", "fx-two"]], ["fx-single", ["fx-single"]]]);
  const cargo = createCargoAdapter({ root: () => ({ root }) });
  const result = await cargo.inspectCurrent(["fx-multi", "fx-single", "absent-crate"], replies(new Map([[root, list]])));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [multi, single, absent] = result.inspections;
  assert.equal(multi.status, "installed");
  assert.equal(single.status, "installed");
  assert.equal(absent.status, "absent");
  if (multi.status !== "installed") return;
  assert.match(multi.fingerprint.immutableId!, /^fx-multi 0\.1\.0 \(path\+file:\/\/\/fixture\/cargo\/fx-multi\)$/);
  assert.equal(multi.fingerprint.instanceId!.split("|").length, 2);
  const plan = planRemoval(cargo, evidence("cargo install fx-multi", root)[0], multi);
  assert.equal(plan.kind, "manual");
  if (plan.kind === "manual") assert.match(plan.reason, /path, git repository or alternate registry/);
});

test("same crate in two roots is two identities, each planned with its exact --root", async (t) => {
  const base = await temp(t);
  const one = join(base, "root one");
  const two = join(base, "root-two");
  const lists = new Map([[one, await makeRoot(one, [{ name: "fx-reg", version: "2.0.0", bins: ["fx-reg"] }])],
    [two, await makeRoot(two, [{ name: "fx-reg", version: "3.1.0", bins: ["fx-reg"] }])]]);
  for (const [root, version] of [[one, "2.0.0"], [two, "3.1.0"]]) {
    const cargo = createCargoAdapter({ root: () => ({ root }) });
    const result = await cargo.inspectCurrent(["fx-reg"], replies(lists));
    assert.ok(result.status === "ok" && result.scope === root);
    const [item] = result.inspections;
    assert.ok(item.status === "installed" && item.fingerprint.version === version);
    assert.deepEqual(planRemoval(cargo, evidence("cargo install fx-reg", root)[0], item),
      { kind: "argv", executable, args: cargoUninstallArgs(root, "fx-reg", version) });
    assert.deepEqual(cargoUninstallArgs(root, "fx-reg", version).slice(-4), ["--root", root, "--", `fx-reg@${version}`]);
    const pinned = planRemoval(cargo, evidence(`cargo install fx-reg@${version === "2.0.0" ? "3.1.0" : "2.0.0"}`, root)[0], item);
    assert.equal(pinned.kind, "manual");
  }
});

test("missing, linked or replaced binaries are unknown; spread timestamps are ambiguous; disagreement is never absence", async (t) => {
  const root = await temp(t);
  const crates = [{ name: "fx-multi", version: "1.0.0", bins: ["fx-one", "fx-two"] }, { name: "fx-gone", version: "1.0.0", bins: ["fx-gone"] }];
  const lists = new Map([[root, await makeRoot(root, crates)]]);
  const cargo = createCargoAdapter({ root: () => ({ root }) });
  const inspect = async (names = ["fx-multi", "fx-gone"]) => {
    const result = await cargo.inspectCurrent(names, replies(lists));
    assert.equal(result.status, "ok");
    return result.status === "ok" ? result.inspections : [];
  };
  const [fresh] = await inspect();
  assert.ok(fresh.status === "installed" && typeof fresh.installedAt === "number");
  await utimes(join(root, "bin", "fx-two"), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  const [spread] = await inspect();
  assert.ok(spread.status === "installed" && spread.installedAt === null, "binaries written an hour apart must not yield a timestamp");
  assert.ok(fresh.status === "installed" && spread.status === "installed" && fresh.fingerprint.instanceId !== spread.fingerprint.instanceId);

  await rm(join(root, "bin", "fx-gone"));
  assert.equal((await inspect())[1].status, "unknown");
  await symlink("/bin/sh", join(root, "bin", "fx-gone"));
  assert.equal((await inspect())[1].status, "unknown");

  lists.set(root, listing([{ ...crates[0], version: "1.0.1" }, crates[1]]));
  const mismatch = await cargo.inspectCurrent(["fx-multi"], replies(lists));
  assert.equal(mismatch.status, "unknown");
  const empty = await temp(t);
  const nothing = await createCargoAdapter({ root: () => ({ root: join(empty, "never-created") }) })
    .inspectCurrent(["fx-multi"], replies(new Map([[join(empty, "never-created"), ""]])));
  assert.ok(nothing.status === "ok" && nothing.inspections[0].status === "absent");
  const configured = await createCargoAdapter({ root: () => ({ reason: "A custom cargo install.root is configured." }) })
    .inspectCurrent(["fx-multi"], replies(lists));
  assert.deepEqual(configured, { status: "unknown", reason: "A custom cargo install.root is configured." });
});

test("TUI removal runs the pinned fake cargo once, for one crate in one root, then verifies absence", async (t) => {
  const base = await temp(t);
  const root = join(base, "cargo root");
  const other = join(base, "other-root");
  const toolchain = join(base, "toolchain");
  const log = join(base, "invocation.log");
  await makeRoot(other, [{ name: "fx-reg", version: "2.0.0", bins: ["fx-reg"] }]);
  const before = [{ name: "fx-reg", version: "2.0.0", bins: ["fx-reg"] }, { name: "fx-keep", version: "1.0.0", bins: ["fx-keep"] }];
  await writeFile(join(base, "list-before.txt"), await makeRoot(root, before));
  await writeFile(join(base, "list-after.txt"), listing([before[1]]));
  const after = { installs: { [`fx-keep 1.0.0 (${registry})`]: { bins: ["fx-keep"] } } };
  await writeFile(join(base, "after.json"), JSON.stringify(after));
  await writeFile(join(base, "list.txt"), await readFile(join(base, "list-before.txt")));
  await mkdir(join(toolchain, "bin"), { recursive: true });
  await writeFile(join(toolchain, "bin", "cargo"), `#!/bin/sh
for arg in "$@"; do last="$arg"; done
case "$*" in
  *"install --list --root ${root}") /bin/cat '${join(base, "list.txt")}'; exit 0;;
  *"uninstall --root ${root} --"*)
    /usr/bin/printf '%s\\n' "$@" > '${log}'
    [ "$last" = "fx-reg@2.0.0" ] || exit 9
    /bin/rm '${join(root, "bin", "fx-reg")}' && /bin/cp '${join(base, "after.json")}' '${join(root, ".crates2.json")}' && /bin/cp '${join(base, "list-after.txt")}' '${join(base, "list.txt")}'
    exit $?;;
esac
exit 5
`, { mode: 0o755 });
  const runtime = async () => ({ trustedRoots: [toolchain], binDirectories: [join(toolchain, "bin")] });
  const cargo = createCargoAdapter({ root: () => ({ root }), runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: cargo.probeDefinitions() });
  const result = await cargo.inspectCurrent(["fx-reg", "fx-keep"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  await mkdir(join(base, "agent"));
  const state = createDecisionStore({ agentDir: join(base, "agent") });
  const executor = await cargo.createExecutor!(inspection.fingerprint, state);
  assert.ok(executor);
  for (const command of ["sudo cargo install fx-reg", "cargo install --root /x fx-reg", "cargo install fx-reg@9.9.9"]) {
    const [item] = evidence(command, root);
    assert.equal((await executor.prepare({ mode: "tui", evidence: item, inspection })).status, "blocked", command);
  }
  const [item] = evidence("cargo install fx-reg", root);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.equal(prepared.proposal.plan.kind, "argv");
  if (prepared.proposal.plan.kind !== "argv") return;
  assert.deepEqual(prepared.proposal.plan.args, cargoUninstallArgs(root, "fx-reg", "2.0.0"));
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }), { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), prepared.proposal.plan.args);
  await assert.rejects(readFile(join(root, "bin", "fx-reg")), { code: "ENOENT" });
  await readFile(join(root, "bin", "fx-keep"));
  await readFile(join(other, "bin", "fx-reg"));
});
