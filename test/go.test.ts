import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import type { InstallEvidence, Inspection, InstalledInspection, ProbeRequest, ProbeResult, ReadOnlyProbe } from "../src/contracts.ts";
import {
  createGoAdapter, defaultGoBin, detectGo, goBinaryName, goProbeEnv, isGoImportPath, localGoRuntime, parseGoVersionM,
} from "../src/managers/go.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { confirmInstall } from "../src/install-results.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const version = "go1.27.5";
const fixtureDir = new URL(`./fixtures/go/${version}/`, import.meta.url);
const recordedBin = await readFile(new URL("version-m-bin.txt", fixtureDir), "utf8");
const recordedCollision = await readFile(new URL("version-m-collision.txt", fixtureDir), "utf8");
const goExecutable = "/fixture/go/bin/go";
const executableStamp = "d".repeat(64);

const tool = "example.test/fixture/tool";
const versioned = "example.test/fixture/versioned/v2";
const alpha = "example.test/fixture/multi/cmd/alpha";
const beta = "example.test/fixture/multi/cmd/beta";
const other = "example.test/other/tool";

/** Replays recorded `go version -m` output for a temporary directory. */
const listing = (root: string, text = recordedBin) => text.replaceAll("/fixture/go-bin", root);
/** One recorded entry only (the file's block), so a test can drop or alter single binaries. */
function entries(root: string, text = recordedBin): Map<string, string> {
  const blocks = new Map<string, string>();
  let name = "";
  for (const line of listing(root, text).split("\n")) {
    if (line && !line.startsWith("\t")) name = line.slice(root.length + 1, line.lastIndexOf(": "));
    if (line) blocks.set(name, `${blocks.get(name) ?? ""}${line}\n`);
  }
  return blocks;
}

async function temp(t: TestContext, prefix = "pi-leftovers-go-") {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeBin(dir: string, names: readonly string[] = ["alpha", "beta", "tool", "versioned"]): Promise<string> {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  for (const name of names) await writeFile(join(bin, name), `#!/bin/sh\n# ${name}\n`, { mode: 0o755 });
  return bin;
}

function replies(text: (root: string) => string) {
  const calls: ProbeRequest[] = [];
  const probe: ReadOnlyProbe & { calls: ProbeRequest[] } = { calls, async run(request): Promise<ProbeResult> {
    calls.push(request);
    return request.id === "go.version-m" ? { status: "ok", executable: goExecutable, executableStamp, stdout: text(request.parameters[0]) }
      : { status: "unknown", reason: "unsafe" };
  } };
  return probe;
}

function evidence(command: string, scope?: string, timestamp = Date.now() - 60_000): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c", timestamp, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectGo).map((item) => scope ? { ...item, identity: { manager: "go", scope, normalizedName: item.normalizedName } } : item);
}

async function inspect(root: string, names: string[], text = listing(root)) {
  const go = createGoAdapter({ bin: () => ({ root }) });
  const result = await go.inspectCurrent(names, replies(() => text));
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  return result.status === "ok" ? result.inspections : [];
}
const installed = (item: Inspection): InstalledInspection => {
  assert.equal(item.status, "installed", item.status === "unknown" ? item.reason : "");
  return item as InstalledInspection;
};

// ---- shared adapter suite ---------------------------------------------------
let conformanceRoot = "/fixture/go-conformance-unset";
adapterConformance({
  adapter: createGoAdapter({ bin: () => ({ root: conformanceRoot }) }),
  installed: [tool, versioned],
  matching: [`go install ${tool}@v1.2.3`, `go install -trimpath -ldflags '-s -w' ${versioned}@latest`, `go install -v ${tool}@v1.2.3 ${tool}@v1.2.3`],
  rejected: ["go build", "go install", "go install ./cmd/x", "go install example.test/x/...@latest", "go install example.test/x/cmd", "go install example.test/x@",
    "go install -n example.test/x@v1.0.0", "go install --bogus example.test/x@v1.0.0", "go install 'a;b@v1'", "go install $(id)@v1",
    "go install ../x@v1.0.0", "go install /abs/x@v1.0.0", "go install x@v1.0.0", "go install example.test/x@v1.0.0 y", "echo go install example.test/x@v1.0.0",
    "go install example.test/../x@v1.0.0", "go install example.test/x@v1.0.0@v2"],
  async fixture() {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-go-conformance-")));
    const bin = await makeBin(dir);
    conformanceRoot = bin;
    return {
      respond: (request): ProbeResult => request.id === "go.version-m" && request.parameters[0] === bin
        ? { status: "ok", executable: goExecutable, executableStamp, stdout: listing(bin) } : { status: "unknown", reason: "unsafe" },
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  },
});

// ---- detection ---------------------------------------------------------------
test("GOFLAGS=-mod=mod and a PIPESTATUS report keep a Go install detectable", () => {
  const [mod] = evidence(`GOFLAGS=-mod=mod go install ${tool}@latest 2>&1 | tail -1; echo exit=${"$"}{PIPESTATUS[0]}`);
  assert.equal(mod.normalizedName, tool);
  assert.deepEqual(mod.uncertainty, ["execution"]);
  const [flagged] = evidence(`GOFLAGS=-x go install ${tool}@latest`);
  assert.ok(flagged.manualOnly);
});

test("Go install before a status echo is visible but manual; dynamic targets stay rejected", () => {
  for (const suffix of ['2>&1 | tail -5; echo "exit: $?"', "&& ~/go/bin/tool --version"]) {
    const items = evidence(`go install ${tool}@latest ${suffix}`);
    assert.equal(items.length, 1);
    assert.equal(items[0].normalizedName, tool);
    assert.ok(items[0].manualOnly);
    assert.ok(items[0].uncertainty.includes("execution"));
  }
  assert.deepEqual(evidence('go install "$PKG"@latest; echo "$?"'), []);
  assert.deepEqual(evidence(`cd ~/project && go install ${tool}@latest`), []);
});

test("detects literal path@version installs and keeps overrides, sudo and unusual flags manual-only", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedVersion, manualOnly }) => [normalizedName, requestedVersion, manualOnly]);
  assert.deepEqual(rows(`go install ${tool}@v1.2.3`), [[tool, "v1.2.3", false]]);
  assert.deepEqual(rows(`go install ${versioned}@latest ${versioned}@latest`), [[versioned, "latest", false], [versioned, "latest", false]]);
  assert.deepEqual(rows(`go install -trimpath -tags=a,b -ldflags "-s -w" -mod=mod ${tool}@master`), [[tool, "master", false]]);
  for (const command of [`GOBIN=/elsewhere go install ${tool}@v1.0.0`, `GOPATH=/x go install ${tool}@v1.0.0`, `GOFLAGS=-x go install ${tool}@v1.0.0`,
    `sudo go install ${tool}@v1.0.0`, `go install -toolexec /bin/x ${tool}@v1.0.0`, `go install -o /x/y ${tool}@v1.0.0`, `go install -modfile x.mod ${tool}@v1.0.0`,
    `go install -overlay o.json ${tool}@v1.0.0`, `go install -C /elsewhere ${tool}@v1.0.0`]) {
    assert.deepEqual(rows(command).map((row) => row[2]), [true], command);
  }
  for (const command of ["go install ./...", "go install example.test/x/...@v1.0.0", `go install ${tool}`, `go install ${tool}@`, "go install ./x@v1.0.0",
    `go install -n ${tool}@v1.0.0`, `go install -unknown ${tool}@v1.0.0`, `go install ${tool}@$VERSION`, `go install $PKG@v1.0.0`]) {
    assert.deepEqual(rows(command).filter(([, , manual]) => !manual), [], command);
  }
  assert.equal(goBinaryName(versioned), "versioned");
  assert.equal(goBinaryName(alpha), "alpha");
  assert.equal(goBinaryName("example.test/pkg.v3"), undefined);
  assert.equal(isGoImportPath("example.test/x/*"), false);
});

// ---- scope resolution ------------------------------------------------------------
test("the install directory comes from Pi's environment: GOBIN, then the first GOPATH entry, then ~/go/bin", async (t) => {
  const base = await temp(t);
  const home = join(base, "home");
  const gobin = join(base, "custom bin");
  const first = join(base, "first");
  const second = join(base, "second");
  for (const dir of [home, gobin, first, second]) await mkdir(dir, { recursive: true });
  const noEnvFile = { GOENV: "off" };
  assert.deepEqual(defaultGoBin({ ...noEnvFile, GOBIN: gobin, GOPATH: first }, home), { root: gobin });
  assert.deepEqual(defaultGoBin({ ...noEnvFile, GOPATH: `${first}:${second}` }, home), { root: join(first, "bin") });
  assert.deepEqual(defaultGoBin({ ...noEnvFile }, home), { root: join(home, "go", "bin") });
  assert.ok("reason" in defaultGoBin({ ...noEnvFile, GOBIN: "relative/bin" }, home));
  assert.ok("reason" in defaultGoBin({ ...noEnvFile, GOPATH: `:${first}` }, home));
  const envFile = join(base, "goenv");
  await writeFile(envFile, "GOBIN=/somewhere/else\n");
  assert.ok("reason" in defaultGoBin({ GOENV: envFile }, home), "a persistent go env GOBIN is not guessed");
  await writeFile(envFile, "GOFLAGS=-v\n");
  assert.deepEqual(defaultGoBin({ GOENV: envFile }, home), { root: join(home, "go", "bin") });
});

test("the go runtime is the toolchain on Pi's own PATH and cannot download another toolchain", async (t) => {
  const base = await temp(t);
  const bin = join(base, "sdk", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "go"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const runtime = await localGoRuntime({ PATH: `relative/bin:${join(base, "empty")}:${bin}` });
  assert.deepEqual(runtime?.binDirectories, [bin]);
  assert.deepEqual(runtime?.trustedRoots, [join(base, "sdk")]);
  assert.equal(runtime?.extraEnv?.GOTOOLCHAIN, "local");
  assert.equal(runtime?.extraEnv?.GOFLAGS, "");
  assert.equal(goProbeEnv.GOPROXY, "off");
  assert.equal(await localGoRuntime({ PATH: join(base, "empty") }), undefined);
});

// ---- inspection from embedded build metadata -----------------------------------------
test("recorded go version -m output parses; metadata, not file names, identifies binaries", () => {
  const parsed = parseGoVersionM(recordedBin);
  assert.deepEqual([...parsed!.keys()], ["alpha", "beta", "tool", "versioned"].map((name) => `/fixture/go-bin/${name}`));
  assert.deepEqual(parsed!.get("/fixture/go-bin/versioned"), {
    goVersion: version, paths: [versioned], modules: [{ path: versioned, version: "v2.1.0" }], duplicate: false,
  });
  assert.equal(parseGoVersionM("garbage"), undefined);
  assert.equal(parseGoVersionM("\tpath\tx"), undefined);
  assert.equal(parseGoVersionM("")!.size, 0);
});

test("records the real module version, the /vN module suffix and the binary mtime for custom and multi-binary roots", async (t) => {
  const base = await temp(t, "pi-leftovers-go custom-");
  const bin = await makeBin(base);
  const when = new Date("2024-03-04T05:06:07Z");
  await utimes(join(bin, "versioned"), when, when);
  const probe = replies(() => listing(bin));
  const go = createGoAdapter({ bin: () => ({ root: bin }) });
  const result = await go.inspectCurrent([tool, versioned, alpha, beta, other, "example.test/gone", "example.test/pkg.v3"], probe);
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  assert.equal(probe.calls.length, 1, "one go version -m process for every name");
  assert.deepEqual(probe.calls[0], { id: "go.version-m", parameters: [bin] });
  const [t1, v2, a, b, o, gone, dotted] = result.inspections;
  const toolFp = installed(t1).fingerprint;
  assert.deepEqual([toolFp.version, toolFp.location, toolFp.scope, toolFp.executable], ["v1.2.3", join(bin, "tool"), bin, goExecutable]);
  assert.equal(toolFp.filesystem?.root, bin);
  assert.equal(toolFp.filesystem?.targets[0].relativePath, "tool");
  assert.equal(toolFp.filesystem?.targets[0].kind, "file");
  assert.equal(toolFp.filesystem?.targets[0].identity.links, "1");
  assert.equal(installed(v2).fingerprint.version, "v2.1.0");
  assert.equal(installed(v2).installedAt, when.getTime());
  assert.deepEqual([installed(a).fingerprint.version, installed(b).fingerprint.version], ["v0.9.1", "v0.9.1"]);
  assert.equal(o.status, "unknown", "a binary at this name built from another package is a collision, not a match");
  assert.deepEqual(gone, { status: "absent", identity: { manager: "go", scope: bin, normalizedName: "example.test/gone" } });
  assert.equal(dotted.status, "unknown", "binary names that cannot be derived with certainty are never absent");
});

test("a name collision, missing or conflicting metadata and unreleased builds stay unknown; missing files are absent", async (t) => {
  const base = await temp(t);
  const bin = await makeBin(base, ["tool", "alpha", "beta", "versioned"]);
  const blocks = entries(bin);
  const collision = entries(bin, recordedCollision);
  const text = [
    collision.get("tool"), // tool -> example.test/other/tool
    blocks.get("alpha")!.replace("\tmod\t", "\tmod\texample.test/x\tv1.0.0\th1:x\n\tmod\t"), // two modules
    blocks.get("beta")!.replace("\tpath\t", "\tpath\texample.test/extra\n\tpath\t"), // two paths
    // versioned has no metadata at all (not a Go binary)
  ].join("");
  const [collided, conflicting, twoPaths, unreadable, missing] = await inspect(bin, [tool, alpha, beta, versioned, "example.test/not/installed"], text);
  assert.equal(collided.status, "unknown");
  assert.match((collided as { reason: string }).reason, /different Go package/);
  assert.equal(conflicting.status, "unknown");
  assert.equal(twoPaths.status, "unknown");
  assert.equal(unreadable.status, "unknown");
  assert.equal(missing.status, "absent");
  assert.equal((await inspect(bin, [other], collision.get("tool")!))[0].status, "installed", "the other package genuinely owns this binary now");

  for (const [replacement, reason] of [
    ["\tmod\texample.test/fixture/tool\t(devel)\n", /released module version/],
    ["\tmod\texample.test/fixture/tool\tv2.0.0\n", /major version/],
    ["\tmod\texample.test/fixture/tool/v9\tv1.0.0\n", /not inside its recorded module/],
    ["", /missing or conflicting/],
  ] as const) {
    const edited = blocks.get("tool")!.replace(/\tmod\t.*\n/, replacement);
    const [item] = await inspect(bin, [tool], edited);
    assert.equal(item.status, "unknown");
    assert.match((item as { reason: string }).reason, reason);
  }
  const duplicated = `${blocks.get("tool")}${blocks.get("tool")}`;
  assert.equal((await inspect(bin, [tool], duplicated))[0].status, "unknown");
});

test("symlinks, hard links, non-files, unsafe roots and failed probes are never installed or absent", async (t) => {
  const base = await temp(t);
  const bin = await makeBin(base, ["tool", "real"]);
  await writeFile(join(base, "outside"), "x");
  await symlink(join(base, "outside"), join(bin, "alpha"));
  await link(join(bin, "tool"), join(bin, "beta"));
  await mkdir(join(bin, "versioned"));
  const text = listing(bin);
  const states = await inspect(bin, [alpha, beta, versioned, tool], text);
  assert.deepEqual(states.map(({ status }) => status), ["unknown", "unknown", "unknown", "unknown"], "tool itself is hard-linked to beta");
  const go = createGoAdapter({ bin: () => ({ root: bin }) });
  for (const reason of ["unavailable", "timeout", "bad-output"] as const) {
    const result = await go.inspectCurrent([tool], { run: async () => ({ status: "unknown", reason }) });
    assert.equal(result.status, "unknown", reason);
  }
  assert.equal((await go.inspectCurrent([tool], replies(() => "garbage"))).status, "unknown");
  assert.equal((await createGoAdapter({ bin: () => ({ reason: "nope" }) }).inspectCurrent([tool], replies(() => ""))).status, "unknown");

  const loose = join(base, "loose");
  await makeBin(loose, ["tool"]);
  const { chmod } = await import("node:fs/promises");
  await chmod(join(loose, "bin"), 0o777);
  assert.equal((await inspect(join(loose, "bin"), [tool], listing(join(loose, "bin"))))[0].status, "unknown", "group- and world-writable roots fail closed");

  const nowhere = createGoAdapter({ bin: () => ({ root: join(base, "no-such-bin") }) });
  assert.equal((await nowhere.inspectCurrent([tool], replies(() => ""))).status, "unknown", "a missing directory is not proof of absence");
});

test("a swapped file is detected by revalidation and cannot be removed", async (t) => {
  const base = await temp(t);
  const bin = await makeBin(base);
  const go = createGoAdapter({ bin: () => ({ root: bin }) });
  const probe = replies(() => listing(bin));
  const [before] = await inspect(bin, [tool]);
  const first = installed(before);
  assert.equal((await go.revalidate(first.fingerprint, probe)).status, "installed");
  await rm(join(bin, "tool"));
  await writeFile(join(bin, "tool"), "#!/bin/sh\n# swapped\n", { mode: 0o755 });
  const swapped = await go.revalidate(first.fingerprint, probe);
  assert.equal(swapped.status, "installed");
  assert.notEqual((swapped as InstalledInspection).fingerprint.instanceId, first.fingerprint.instanceId);
  assert.notDeepEqual((swapped as InstalledInspection).fingerprint.filesystem, first.fingerprint.filesystem);
  await rm(join(bin, "tool"));
  const without = replies(() => [...entries(bin)].filter(([name]) => name !== "tool").map(([, text]) => text).join(""));
  assert.equal((await go.revalidate(first.fingerprint, without)).status, "absent");
  assert.equal((await go.revalidate(first.fingerprint, probe)).status, "unknown", "a listing that contradicts the filesystem is never absence");
  assert.equal((await go.revalidate({ ...first.fingerprint, manager: "npm" }, probe)).status, "unknown");
});

// ---- planning ----------------------------------------------------------------------------
test("only a verified literal file in the bin root is planned; mismatched or uncertain evidence is manual", async (t) => {
  const base = await temp(t);
  const bin = await makeBin(base);
  const go = createGoAdapter({ bin: () => ({ root: bin }) });
  const [item] = await inspect(bin, [tool]);
  const inspection = installed(item);
  const kind = (command: string) => {
    const [found] = evidence(command, bin);
    return go.plan(found, inspection).kind;
  };
  assert.equal(kind(`go install ${tool}@v1.2.3`), "file");
  assert.equal(kind(`go install ${tool}@latest`), "file");
  assert.equal(kind(`go install ${tool}@v1.2.4`), "manual", "requested version does not verify the installed one");
  assert.equal(kind(`go install ${tool}@master`), "manual");
  assert.equal(kind(`GOBIN=/x go install ${tool}@v1.2.3`), "manual");
  assert.equal(kind(`sudo go install ${tool}@v1.2.3`), "manual");
  const plan = go.plan(evidence(`go install ${tool}@v1.2.3`, bin)[0], inspection);
  assert.deepEqual(plan, { kind: "file", ...inspection.fingerprint.filesystem });
  const end = Date.now();
  const piped = evidence(`go install ${tool}@latest 2>&1 | tail -1`, bin)[0].command.call;
  const call = { ...piped, result: { ...piped.result, installs: { finished: end, npmAdded: false } } };
  const live = { ...inspection, installedAt: end - 1000 };
  assert.equal(confirmInstall(call, go, live)?.requestedVersion, "latest");
  assert.equal(confirmInstall(call, go, { ...live, installedAt: end + 1 }), undefined);
  assert.equal(confirmInstall({ ...call, command: call.command.replace("latest", "master") }, go, live), undefined);
  assert.equal(confirmInstall(call, go, { ...live, fingerprint: { ...live.fingerprint, immutableId: "wrong" } }), undefined);
  const noFilesystem = { ...inspection, fingerprint: { ...inspection.fingerprint, filesystem: undefined } };
  assert.equal(go.plan(evidence(`go install ${tool}@v1.2.3`, bin)[0], noFilesystem).kind, "manual");
  assert.match(go.describeSource(evidence(`go install ${tool}@v1.2.3`)[0], { exact: "v1.2.3" }), /^go install example\.test\/fixture\/tool@v1\.2\.3$/);
});

// ---- constrained removal ---------------------------------------------------------------------
async function fakeToolchain(base: string, bin: string, log: string) {
  const toolchain = join(base, "toolchain");
  await mkdir(join(toolchain, "bin"), { recursive: true });
  const blocks = entries(bin);
  const parts: string[] = [];
  for (const [name, text] of blocks) {
    await writeFile(join(base, `meta-${name}.txt`), text);
    parts.push(`[ -e '${join(bin, name)}' ] && /bin/cat '${join(base, `meta-${name}.txt`)}'`);
  }
  await writeFile(join(toolchain, "bin", "go"), `#!/bin/sh
/usr/bin/printf '%s|%s|%s|%s\\n' "$*" "$GOTOOLCHAIN" "\${GOFLAGS-unset}" "$GOPROXY" >> '${log}'
[ "$1 $2 $3" = "version -m ${bin}" ] || exit 9
${parts.join("\n")}
exit 0
`, { mode: 0o755 });
  return toolchain;
}

test("TUI removal deletes exactly one verified file through the filesystem executor and runs only go version -m", async (t) => {
  const base = await temp(t);
  const bin = await makeBin(base);
  const log = join(base, "invocations.log");
  const toolchain = await fakeToolchain(base, bin, log);
  const runtime = async () => ({ trustedRoots: [toolchain], binDirectories: [join(toolchain, "bin")], extraEnv: goProbeEnv });
  const go = createGoAdapter({ bin: () => ({ root: bin }), runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: go.probeDefinitions() });
  const result = await go.inspectCurrent([tool, versioned], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = installed(result.inspections[0]);
  await mkdir(join(base, "agent"));
  const state = createDecisionStore({ agentDir: join(base, "agent") });
  const executor = await go.createExecutor!(inspection.fingerprint, state);
  assert.ok(executor);
  for (const command of [`sudo go install ${tool}@v1.2.3`, `GOBIN=${bin} go install ${tool}@v1.2.3`, `go install ${tool}@v9.9.9`]) {
    const [item] = evidence(command, bin);
    assert.equal((await executor.prepare({ mode: "tui", evidence: item, inspection })).status, "blocked", command);
  }
  const [item] = evidence(`go install ${tool}@v1.2.3`, bin);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.equal(prepared.proposal.plan.kind, "file");
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }), { status: "removed", historyRecorded: true });
  await assert.rejects(readFile(join(bin, "tool")), { code: "ENOENT" });
  for (const keep of ["versioned", "alpha", "beta"]) await readFile(join(bin, keep));
  const lines = (await readFile(log, "utf8")).trimEnd().split("\n");
  assert.ok(lines.length >= 2);
  assert.ok(lines.every((line) => line === `version -m ${bin}|local||off`), lines.join("\n"));
});

test("removal is blocked when the file is swapped, replaced by a link or hard-linked after review", async (t) => {
  for (const mutate of ["swap", "symlink", "hardlink"] as const) {
    const base = await temp(t);
    const bin = await makeBin(base);
    const toolchain = await fakeToolchain(base, bin, join(base, "log"));
    const runtime = async () => ({ trustedRoots: [toolchain], binDirectories: [join(toolchain, "bin")], extraEnv: goProbeEnv });
    const go = createGoAdapter({ bin: () => ({ root: bin }), runtime });
    const probe = createInventoryProbe({ ...(await runtime()), definitions: go.probeDefinitions() });
    const result = await go.inspectCurrent([tool, versioned], probe);
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    const inspection = installed(result.inspections[0]);
    await mkdir(join(base, "agent"));
    const executor = await go.createExecutor!(inspection.fingerprint, createDecisionStore({ agentDir: join(base, "agent") }));
    const [item] = evidence(`go install ${tool}@v1.2.3`, bin);
    const prepared = await executor!.prepare({ mode: "tui", evidence: item, inspection });
    assert.equal(prepared.status, "ready", mutate);
    if (prepared.status !== "ready") return;
    if (mutate === "swap") { await rm(join(bin, "tool")); await writeFile(join(bin, "tool"), "#!/bin/sh\n# other\n", { mode: 0o755 }); }
    if (mutate === "symlink") { await rm(join(bin, "tool")); await symlink(join(bin, "versioned"), join(bin, "tool")); }
    if (mutate === "hardlink") await link(join(bin, "tool"), join(base, "extra-link"));
    const outcome = await executor!.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal });
    assert.notEqual(outcome.status, "removed", mutate);
    await readFile(join(bin, "tool"));
    await readFile(join(bin, "versioned"));
  }
});

test("the probe definition accepts only the approved root", () => {
  const [definition] = createGoAdapter({ bin: () => ({ root: "/fixture/go-bin" }) }).probeDefinitions();
  assert.deepEqual(definition.args(["/fixture/go-bin"]), ["version", "-m", "/fixture/go-bin"]);
  for (const parameters of [[], ["/fixture/other"], ["/fixture/go-bin", "-x"], ["/fixture/go-bin/tool"], ["-m"]]) {
    assert.equal(definition.args(parameters), undefined, JSON.stringify(parameters));
  }
  assert.equal(createGoAdapter({ bin: () => ({ reason: "x" }) }).probeDefinitions()[0].args(["/fixture/go-bin"]), undefined);
});
