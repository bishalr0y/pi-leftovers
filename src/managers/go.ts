import { readFileSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { FilesystemRemovalPlan, InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { inspectFilesystemRemovalTarget } from "../filesystem-removal.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, validateFilesystemPlan, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

const importElement = /^[A-Za-z0-9._~+-]+$/;
const exactVersion = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+incompatible)?$/;
const selectorPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const textualOverride = /\b(?:GOBIN|GOPATH|GOFLAGS|GOENV|GOROOT|GOWORK|GOOS|GOARCH|GOMODCACHE|GOTOOLCHAIN)\s*=/;
/** Pi's environment decides the install directory; these overrides in a transcript only make evidence manual-only. */
const scopeKeys = new Set(["GOBIN", "GOPATH", "GOFLAGS", "GOENV", "GOROOT", "GOOS", "GOARCH", "GOTOOLCHAIN", "GOWORK", "GOMODCACHE", "HOME"]);

/** Whether a string is a literal module-style import path: a dotted host, no wildcards, no local path. */
export function isGoImportPath(value: string): boolean {
  if (value.length > 200 || value.startsWith("/") || value.endsWith("/")) return false;
  const parts = value.split("/");
  return /^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+$/.test(parts[0]) && parts.every((part) => !part.includes("..") && importElement.test(part));
}

/** The file name `go install` gives a main package; undefined when it cannot be derived with certainty. */
export function goBinaryName(importPath: string): string | undefined {
  if (!isGoImportPath(importPath)) return undefined;
  const parts = importPath.split("/");
  if (parts.length > 1 && /^v(?:[2-9]|[1-9]\d+)$/.test(parts[parts.length - 1])) parts.pop();
  const name = parts[parts.length - 1];
  if (parts.length < 2 || /\.v\d+$/.test(name) || !/^[A-Za-z0-9][A-Za-z0-9_+-]*(?:\.[A-Za-z0-9_+-]+)*$/.test(name)) return undefined;
  return name;
}

// ---- detection (pure) ------------------------------------------------------

const booleanFlags = new Set(["a", "v", "x", "race", "msan", "asan", "trimpath", "work", "modcacherw", "cover"]);
const valueFlags = new Set(["ldflags", "gcflags", "asmflags", "gccgoflags", "tags", "p", "mod"]);
/** Flags that move or change what is installed; the evidence is kept but never removable. */
const manualValueFlags = new Set(["modfile", "overlay", "toolexec", "pkgdir", "C", "installsuffix", "buildmode", "o", "compiler", "coverpkg", "covermode"]);
const manualBooleanFlags = new Set(["linkshared"]);

export function detectGo(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (argv[0] !== "go" || argv[1] !== "install" || call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0)
    || uncertainty.includes("expansion")) return [];
  // The splitter tracks only some overrides (GOBIN, GOPATH, HOME); any textual assignment of the others is also manual-only.
  const safeGoFlags = context.scopeOverrides.GOFLAGS === "-mod=mod";
  let manual = Object.keys(context.scopeOverrides).some((key) => scopeKeys.has(key) && !(key === "GOFLAGS" && safeGoFlags))
    || (textualOverride.test(call.command ?? "") && !/^GOFLAGS=-mod=mod[ \t]+go install /.test(call.command ?? ""));
  let options = true;
  const specs: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-") && arg !== "-") {
      const equals = arg.indexOf("=");
      const flag = (equals === -1 ? arg : arg.slice(0, equals)).replace(/^--?/, "");
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (booleanFlags.has(flag) && (inline === undefined || inline === "true")) continue;
      if (flag === "buildvcs" && (inline === undefined || /^(?:true|false|auto)$/.test(inline))) continue;
      if (manualBooleanFlags.has(flag) && inline === undefined) { manual = true; continue; }
      const known = valueFlags.has(flag);
      if (!known && !manualValueFlags.has(flag)) return []; // unknown flags, -n and help give no evidence
      const value = inline ?? argv[++i];
      if (value === undefined || value === "") return [];
      if (!known) manual = true;
      continue;
    }
    specs.push(arg);
  }
  if (!specs.length) return [];
  const evidence: InstallEvidence[] = [];
  for (const spec of specs) {
    const at = spec.indexOf("@");
    if (at === -1) return [];
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    if (!isGoImportPath(name) || !selectorPattern.test(version)) return [];
    evidence.push({
      manager: "go", command, requestedName: name, normalizedName: name, requestedVersion: version,
      identity: null, uncertainty, manualOnly: context.sudo || uncertainty.length > 0 || manual,
    });
  }
  return evidence;
}

// ---- `go version -m` metadata -------------------------------------------------

export interface BuildInfo {
  readonly goVersion: string;
  readonly paths: readonly string[];
  readonly modules: readonly { readonly path: string; readonly version: string }[];
  /** The same file was reported more than once. */
  readonly duplicate: boolean;
}

/** Parses `go version -m <dir>`; undefined for anything unexpected. Entries are keyed by absolute file path. */
export function parseGoVersionM(stdout: string): Map<string, BuildInfo> | undefined {
  const rows = new Map<string, { goVersion: string; paths: string[]; modules: { path: string; version: string }[]; duplicate: boolean }>();
  let current: { goVersion: string; paths: string[]; modules: { path: string; version: string }[]; duplicate: boolean } | undefined;
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    if (line.startsWith("\t")) {
      if (!current) return undefined;
      const fields = line.slice(1).split("\t");
      if (fields[0] === "path") {
        if (fields.length !== 2 || !fields[1]) return undefined;
        current.paths.push(fields[1]);
      } else if (fields[0] === "mod") {
        if (fields.length < 3 || fields.length > 4 || !fields[1] || !fields[2]) return undefined;
        current.modules.push({ path: fields[1], version: fields[2] });
      }
      continue;
    }
    const split = line.lastIndexOf(": ");
    const file = line.slice(0, split);
    const goVersion = line.slice(split + 2);
    if (split < 1 || !isAbsolute(file) || !/^(?:go\S+|devel\b.*)$/.test(goVersion) || /[\0-\x1f]/.test(file)) return undefined;
    const previous = rows.get(file);
    current = { goVersion, paths: [], modules: [], duplicate: previous !== undefined };
    rows.set(file, current);
  }
  return rows;
}

function majorOf(version: string): number | undefined {
  const match = /^v(\d+)\./.exec(version);
  return match ? Number(match[1]) : undefined;
}

/** The module version if the embedded metadata consistently proves this exact import path; otherwise a reason. */
export function verifyBuildInfo(info: BuildInfo, importPath: string): { version: string; module: string } | { reason: string } {
  if (info.duplicate || info.paths.length !== 1 || info.modules.length !== 1) return { reason: "The binary has missing or conflicting Go build metadata." };
  const [path] = info.paths;
  const [{ path: module, version }] = info.modules;
  if (path !== importPath) return { reason: "The binary at this name was built from a different Go package." };
  if (!exactVersion.test(version)) return { reason: "The binary does not record a released module version." };
  if (path !== module && !path.startsWith(`${module}/`)) return { reason: "The binary's package is not inside its recorded module." };
  const suffix = /\/v(\d+)$/.exec(module);
  const major = majorOf(version) ?? -1;
  if (suffix ? major !== Number(suffix[1]) : major > 1 && !version.endsWith("+incompatible") && !module.startsWith("gopkg.in/")) {
    return { reason: "The module major version suffix and the recorded version disagree." };
  }
  return { version, module };
}

// ---- inventory ---------------------------------------------------------------

export function goProbeDefinitions(roots: readonly string[]): ProbeDefinition[] {
  const approved = new Set(roots.filter(isLocalPath));
  return [{
    id: "go.version-m", program: "go", offline: true,
    args: (parameters) => parameters.length === 1 && approved.has(parameters[0]) ? ["version", "-m", parameters[0]] : undefined,
    validateOutput: (stdout) => parseGoVersionM(stdout) !== undefined,
  }];
}

const encode = (value: unknown) => JSON.stringify(value);

type Snapshot = NonNullable<Awaited<ReturnType<typeof inspectFilesystemRemovalTarget>>>;

async function snapshot(root: string, leaf: string): Promise<Snapshot | "missing" | undefined> {
  try { await lstat(join(root, leaf)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined; }
  return inspectFilesystemRemovalTarget(root, leaf, "file");
}

/** Inspect one bin root with a single `go version -m <root>` probe. Absence requires a successful, parseable listing. */
async function inspectRoot(root: string, names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  if (!isLocalPath(root)) return { status: "unknown", reason: "Unsupported Go install directory." };
  const identityOf = (normalizedName: string) => ({ manager: "go", scope: root, normalizedName });
  let rootStats;
  // A missing directory is unknown, not "gone": it may have been moved or unmounted.
  try { rootStats = await lstat(root); }
  catch { return { status: "unknown", reason: "The Go install directory is missing or could not be read." }; }
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) return { status: "unknown", reason: "The Go install directory is not a plain directory." };

  const before = new Map<string, Snapshot | "missing" | undefined>();
  for (const name of names) {
    signal?.throwIfAborted();
    const leaf = goBinaryName(name);
    before.set(name, leaf ? await snapshot(root, leaf) : undefined);
  }
  const reply = await probe.run({ id: "go.version-m", parameters: [root] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `go version -m: ${reply.reason}` };
  const listing = parseGoVersionM(reply.stdout);
  if (!listing) return { status: "unknown", reason: "Unreadable go version output." };

  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = identityOf(normalizedName);
    const unknown = (reason: string): Inspection => ({ status: "unknown", identity, reason });
    const leaf = goBinaryName(normalizedName);
    const first = before.get(normalizedName);
    if (!leaf) { inspections.push(unknown("The binary name for this import path cannot be derived.")); continue; }
    const path = join(root, leaf);
    if (first === "missing") {
      inspections.push(listing.has(path) ? unknown("The binary appeared during inspection.") : { status: "absent", identity });
      continue;
    }
    if (!first) { inspections.push(unknown("The binary is a link, is hard-linked, or is in an unsafe directory.")); continue; }
    const entry = listing.get(path);
    if (!entry) { inspections.push(unknown("No Go build metadata could be read from the binary.")); continue; }
    const verified = verifyBuildInfo(entry, normalizedName);
    if ("reason" in verified) { inspections.push(unknown(verified.reason)); continue; }
    const after = await snapshot(root, leaf);
    if (after === "missing" || !after || encode(after) !== encode(first)) { inspections.push(unknown("The binary changed during inspection.")); continue; }
    let stats;
    try { stats = await lstat(path); } catch { inspections.push(unknown("The binary could not be read.")); continue; }
    if (!stats.isFile()) { inspections.push(unknown("The binary is not a regular file.")); continue; }
    const target = after.target.identity;
    const fingerprint: InstallFingerprint = {
      ...identity, version: verified.version, executable: reply.executable, location: path,
      ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      immutableId: `${verified.module} ${normalizedName} ${verified.version}`,
      instanceId: `${target.device}:${target.inode}:${target.ctimeNs}:${target.size}:${stats.mtimeMs}`,
      filesystem: { root, rootIdentity: after.rootIdentity, targets: [after.target] },
    };
    inspections.push({ status: "installed", fingerprint, installedAt: stats.mtimeMs });
  }
  return { status: "ok", scope: root, inspections };
}

// ---- trusted runtime and default scope -----------------------------------------

function goEnvFile(env: NodeJS.ProcessEnv): string | undefined {
  if (env.GOENV === "off") return undefined;
  if (env.GOENV) return env.GOENV;
  if (process.platform === "darwin") return join(env.HOME || homedir(), "Library", "Application Support", "go", "env");
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "go", "env");
}

/**
 * Where `go install` writes for Pi's own environment: GOBIN, else the first GOPATH entry's bin, else ~/go/bin.
 * Never read from session logs. A persistent `go env -w` GOBIN/GOPATH is reported as unknown, not guessed.
 */
export function defaultGoBin(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || homedir()): { root: string } | { reason: string } {
  const file = goEnvFile(env);
  if (file) {
    try {
      if (/^(?:GOBIN|GOPATH)=/m.test(readFileSync(file, "utf8").slice(0, 1_000_000))) return { reason: "A persistent go env GOBIN or GOPATH is configured." };
    } catch { /* no go env file */ }
  }
  let raw: string;
  if (env.GOBIN) raw = env.GOBIN;
  else {
    const first = env.GOPATH ? env.GOPATH.split(delimiter)[0] : join(home, "go");
    if (!first) return { reason: "GOPATH starts with an empty entry." };
    raw = join(first, "bin");
  }
  if (!isAbsolute(raw)) return { reason: "GOBIN or GOPATH is not an absolute path." };
  let root: string;
  try { root = realpathSync(raw); } catch { root = resolve(raw); }
  return isLocalPath(root) ? { root } : { reason: "Unsupported Go install directory path." };
}

/** Never lets `go` resolve or download another toolchain, read go.work, a go env file or a module proxy. */
export const goProbeEnv = { GOTOOLCHAIN: "local", GOFLAGS: "", GOENV: "off", GOWORK: "off", GOPROXY: "off" } as const;

/** The `go` found on Pi's own PATH, pinned by its real location. Nothing is taken from transcripts. */
export async function localGoRuntime(env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    try {
      const real = await realpath(join(entry, "go"));
      const bin = resolve(real, "..");
      const root = resolve(bin, "..");
      if (!bin.endsWith("/bin") || !(await lstat(real)).isFile()) continue;
      return { trustedRoots: [root], binDirectories: [bin], timeoutMs: 20_000, maxOutputBytes: 4 * 1024 * 1024, extraEnv: goProbeEnv };
    } catch { /* try the next PATH entry */ }
  }
  return undefined;
}

// ---- planning and removal ------------------------------------------------------

export const validateGoPlan: PlanValidator<FilesystemRemovalPlan> = (plan, fingerprint, approved): plan is FilesystemRemovalPlan => {
  if (fingerprint.manager !== "go" || !validateFilesystemPlan(plan, fingerprint, approved)) return false;
  const leaf = goBinaryName(fingerprint.normalizedName);
  return leaf !== undefined && plan.targets[0].relativePath === leaf && plan.targets[0].kind === "file"
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "") && Boolean(fingerprint.instanceId) && Boolean(fingerprint.version);
};

export function createGoAdapter({ bin = () => defaultGoBin(), runtime = () => localGoRuntime() }: {
  readonly bin?: () => { root: string } | { reason: string };
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "go",
    detectorVersion: 3,
    detect: detectGo,
    isCacheableName: (name) => isGoImportPath(name) && goBinaryName(name) !== undefined,
    runtime,
    probeDefinitions() {
      const scope = bin();
      return goProbeDefinitions("root" in scope ? [scope.root] : []);
    },
    async inspectCurrent(names, probe, signal) {
      const scope = bin();
      return "root" in scope ? inspectRoot(scope.root, names, probe, signal) : { status: "unknown", reason: scope.reason };
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "go" || !isLocalPath(expected.scope)) return { status: "unknown", identity, reason: "Invalid Go fingerprint." };
      const result = await inspectRoot(expected.scope, [expected.normalizedName], probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && inspection.fingerprint.executable !== expected.executable) {
        return { status: "unknown", identity, reason: "The go executable changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }): RemovalPlan {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const leaf = goBinaryName(fingerprint.normalizedName);
      const filesystem = fingerprint.filesystem;
      if (fingerprint.manager !== "go" || !leaf || !filesystem || fingerprint.location !== join(fingerprint.scope, leaf)) {
        return manual("Unverified Go binary identity.");
      }
      if (evidence.manager !== "go" || evidence.normalizedName !== fingerprint.normalizedName || evidence.manualOnly
        || evidence.uncertainty.length || !detectGo(evidence.command).some((item) => !item.manualOnly
          && item.normalizedName === fingerprint.normalizedName && item.requestedVersion === evidence.requestedVersion)) {
        return manual("Unverified go install evidence.");
      }
      if (evidence.requestedVersion !== "latest" && evidence.requestedVersion !== fingerprint.version) {
        return manual("The requested Go version does not verify the installed version.");
      }
      return { kind: "file", ...filesystem };
    },
    describeSource(evidence, selector) {
      const version = typeof selector === "object" ? `@${selector.exact}` : selector === "latest" ? "@latest" : selector === "redacted" ? "@<selector redacted>" : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}go install ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "go") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: goProbeDefinitions([fingerprint.scope]) });
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateGoPlan,
        // Removal is performed only by the constrained filesystem executor; there is no argv invocation.
        invoke: async () => ({ status: "unknown", reason: "unsafe" }),
      });
    },
  };
  return adapter;
}

export const goAdapter = createGoAdapter();
