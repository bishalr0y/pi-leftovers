import { constants, readFileSync, realpathSync, type Stats } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { cargoTailInstall } from "../split.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

/** Source ids cargo records for crates.io; every other source (path, git, alternate registry) stays manual. */
const cratesIo = new Set(["registry+https://github.com/rust-lang/crates.io-index", "sparse+https://index.crates.io/"]);
const crateName = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const binName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const timestampSpreadMs = 120_000;

/** crates.io names are case-insensitive and treat `-` and `_` as equivalent. */
export const normalizeCrate = (name: string) => name.toLowerCase().replaceAll("_", "-");
const cargoFlags = ["--offline", "--quiet", "--color", "never"] as const;

// ---- detection (pure) ------------------------------------------------------

const booleanFlags = new Set(["--locked", "--frozen", "--offline", "-q", "--quiet", "-f", "--force", "--all-features",
  "--no-default-features", "--debug", "--bins", "--examples", "--keep-going", "-v", "--verbose"]);
const valueFlags = new Set(["-F", "--features", "-j", "--jobs", "--bin", "--example", "--profile", "--target", "--target-dir", "--color"]);
const versionFlags = new Set(["--version", "--vers"]);
const sourceFlags = new Set(["--git", "--branch", "--tag", "--rev", "--registry", "--index"]);
const scopeFlags = new Set(["--root"]);

export function detectCargo(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (argv[0] !== "cargo" || argv[1] !== "install" || call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0)
    || uncertainty.includes("expansion")) return [];
  let sourceRisk = false;
  let scopeRisk = Object.keys(context.scopeOverrides).some((key) => key === "CARGO_HOME" || key === "CARGO_INSTALL_ROOT");
  let version: string | undefined;
  let options = true;
  const specs: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (booleanFlags.has(flag) && inline === undefined) continue;
      if (!valueFlags.has(flag) && !versionFlags.has(flag) && !sourceFlags.has(flag) && !scopeFlags.has(flag)) return [];
      const value = inline ?? argv[++i];
      if (value === undefined || value === "") return [];
      if (versionFlags.has(flag)) version = value;
      if (sourceFlags.has(flag)) sourceRisk = true;
      if (scopeFlags.has(flag)) scopeRisk = true;
      continue;
    }
    specs.push(arg);
  }
  // `--path` installs have no crate name to inspect, and cargo rejects --version with several crates.
  if (!specs.length || (version !== undefined && specs.length > 1)) return [];
  const evidence: InstallEvidence[] = [];
  for (const spec of specs) {
    const at = spec.indexOf("@");
    const name = at === -1 ? spec : spec.slice(0, at);
    const requested = at === -1 ? version : spec.slice(at + 1);
    if (!crateName.test(name) || (at !== -1 && (version !== undefined || !requested))) return [];
    if (requested !== undefined && !/^[\x21-\x7e]{1,64}$/.test(requested)) return [];
    evidence.push({
      manager: "cargo", command, requestedName: name, normalizedName: normalizeCrate(name),
      ...(requested === undefined ? {} : { requestedVersion: requested }),
      identity: null, uncertainty,
      manualOnly: context.sudo || uncertainty.length > 0 || sourceRisk || scopeRisk,
    });
  }
  return evidence;
}

// ---- inventory ---------------------------------------------------------------

type Listed = { readonly name: string; readonly version: string; readonly bins: readonly string[] };
type Recorded = Listed & { readonly sourceId: string };

/** Parses `cargo install --list`; undefined for anything unexpected. */
export function parseCargoList(stdout: string): Map<string, Listed> | undefined {
  const rows = new Map<string, Listed>();
  let current: { name: string; version: string; bins: string[] } | undefined;
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const head = /^([A-Za-z][A-Za-z0-9_-]{0,63}) v(\S+?)(?: \((.+)\))?:$/.exec(line);
    if (head) {
      if (!exactVersion.test(head[2]) || rows.has(normalizeCrate(head[1]))) return undefined;
      current = { name: head[1], version: head[2], bins: [] };
      rows.set(normalizeCrate(head[1]), current);
      continue;
    }
    const bin = /^    (\S+)$/.exec(line);
    if (!bin || !current || !binName.test(bin[1])) return undefined;
    current.bins.push(bin[1]);
  }
  return rows;
}

async function readMetadata(root: string): Promise<Map<string, Recorded> | "missing" | undefined> {
  const path = join(root, ".crates2.json");
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 4 * 1024 * 1024) return undefined;
      const data = JSON.parse(await file.readFile("utf8")) as { installs?: Record<string, { bins?: unknown }> };
      if (!data || typeof data.installs !== "object" || data.installs === null) return undefined;
      const rows = new Map<string, Recorded>();
      for (const [key, value] of Object.entries(data.installs)) {
        const id = /^([A-Za-z][A-Za-z0-9_-]{0,63}) (\S+) \((\S+)\)$/.exec(key);
        const bins = value?.bins;
        if (!id || !exactVersion.test(id[2]) || !Array.isArray(bins) || !bins.every((bin) => typeof bin === "string" && binName.test(bin))
          || rows.has(normalizeCrate(id[1]))) return undefined;
        rows.set(normalizeCrate(id[1]), { name: id[1], version: id[2], sourceId: id[3], bins: bins as string[] });
      }
      return rows;
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return undefined;
  }
}

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((value, i) => value === [...b].sort()[i]);

async function binaries(root: string, bins: readonly string[]): Promise<Stats[] | undefined> {
  const found: Stats[] = [];
  for (const bin of bins) {
    const path = join(root, "bin", bin);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || await realpath(path) !== path) return undefined;
      found.push(info);
    } catch { return undefined; }
  }
  return found;
}

export function cargoProbeDefinitions(roots: readonly string[]): ProbeDefinition[] {
  const approved = new Set(roots.filter(isLocalPath));
  return [{
    id: "cargo.list", program: "cargo", offline: true,
    args: (parameters) => parameters.length === 1 && approved.has(parameters[0])
      ? [...cargoFlags, "install", "--list", "--root", parameters[0]] : undefined,
    validateOutput: (stdout) => parseCargoList(stdout) !== undefined,
  }];
}

/** Inspect one install root. Absence requires an agreeing listing and metadata file. */
async function inspectRoot(root: string, names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const reply = await probe.run({ id: "cargo.list", parameters: [root] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `cargo install --list: ${reply.reason}` };
  const listed = parseCargoList(reply.stdout);
  const metadata = await readMetadata(root);
  if (!listed || metadata === undefined) return { status: "unknown", reason: "Unreadable cargo install metadata." };
  const recorded = metadata === "missing" ? new Map<string, Recorded>() : metadata;
  if (listed.size !== recorded.size || [...listed].some(([key, item]) => {
    const other = recorded.get(key);
    return !other || other.version !== item.version || !same(other.bins, item.bins);
  })) return { status: "unknown", reason: "cargo listing and install metadata disagree." };
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = { manager: "cargo", scope: root, normalizedName };
    const entry = recorded.get(normalizedName);
    if (!entry) { inspections.push({ status: "absent", identity }); continue; }
    const stats = await binaries(root, entry.bins);
    if (!stats?.length) {
      inspections.push({ status: "unknown", identity, reason: "A binary owned by this crate is missing, linked or replaced." });
      continue;
    }
    const times = stats.map(({ mtimeMs }) => mtimeMs);
    const fingerprint: InstallFingerprint = {
      ...identity, version: entry.version, executable: reply.executable, location: join(root, "bin"),
      ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      immutableId: `${entry.name} ${entry.version} (${entry.sourceId})`,
      instanceId: entry.bins.map((bin, i) => `${bin}:${stats[i].dev}:${stats[i].ino}:${stats[i].ctimeMs}:${stats[i].mtimeMs}:${stats[i].size}`).join("|"),
    };
    // Binaries from one install share a write time; otherwise the timestamp is ambiguous.
    const installedAt = Math.max(...times) - Math.min(...times) <= timestampSpreadMs ? Math.max(...times) : null;
    inspections.push({ status: "installed", fingerprint, installedAt });
  }
  return { status: "ok", scope: root, inspections };
}

// ---- trusted runtime and default scope ---------------------------------------

/** cargo's default install root for this process; custom `install.root` config is reported as unknown. */
export function defaultCargoRoot(env: NodeJS.ProcessEnv = process.env): { root: string } | { reason: string } {
  const home = env.CARGO_HOME || join(homedir(), ".cargo");
  const raw = env.CARGO_INSTALL_ROOT || home;
  if (!isAbsolute(raw)) return { reason: "CARGO_HOME or CARGO_INSTALL_ROOT is not an absolute path." };
  for (const name of ["config.toml", "config"]) {
    try {
      if (/^\s*\[install\]|^\s*install\.root\s*=/m.test(readFileSync(join(home, name), "utf8").slice(0, 1_000_000))) {
        return { reason: "A custom cargo install.root is configured." };
      }
    } catch { /* no config file */ }
  }
  let root: string;
  try { root = realpathSync(raw); } catch { root = resolve(raw); }
  return isLocalPath(root) ? { root } : { reason: "Unsupported cargo install root path." };
}

/** The default rustup toolchain's own cargo. The ~/.cargo/bin proxy needs rustup state the probe environment does not carry. */
export async function rustupCargoRuntime(env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  const rustup = env.RUSTUP_HOME || join(homedir(), ".rustup");
  try {
    const settings = readFileSync(join(rustup, "settings.toml"), "utf8").slice(0, 100_000);
    const toolchain = /^default_toolchain\s*=\s*"([A-Za-z0-9._-]{1,128})"\s*$/m.exec(settings)?.[1];
    if (!toolchain || toolchain.startsWith(".")) return undefined;
    const dir = await realpath(join(rustup, "toolchains", toolchain));
    const bin = join(dir, "bin");
    if (!(await stat(join(bin, "cargo"))).isFile()) return undefined;
    return { trustedRoots: [dir], binDirectories: [bin] };
  } catch { return undefined; }
}

// ---- planning and removal ------------------------------------------------------

function crateId(fingerprint: InstallFingerprint) {
  const id = /^([A-Za-z][A-Za-z0-9_-]{0,63}) (\S+) \((\S+)\)$/.exec(fingerprint.immutableId ?? "");
  return id && normalizeCrate(id[1]) === fingerprint.normalizedName && id[2] === fingerprint.version
    ? { name: id[1], version: id[2], sourceId: id[3] } : undefined;
}

export const cargoUninstallArgs = (root: string, name: string, version: string) =>
  [...cargoFlags, "uninstall", "--root", root, "--", `${name}@${version}`];

export const validateCargoPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const id = crateId(fingerprint);
  return fingerprint.manager === "cargo" && !!id && cratesIo.has(id.sourceId) && approved.get(fingerprint.scope) === fingerprint.executable
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "") && Boolean(fingerprint.instanceId)
    && fingerprint.location === join(fingerprint.scope, "bin") && plan.kind === "argv" && plan.executable === fingerprint.executable
    && plan.args.length === cargoUninstallArgs(fingerprint.scope, id.name, id.version).length
    && cargoUninstallArgs(fingerprint.scope, id.name, id.version).every((arg, i) => plan.args[i] === arg);
};

export function createCargoAdapter({ root = () => defaultCargoRoot(), runtime = () => rustupCargoRuntime() }: {
  readonly root?: () => { root: string } | { reason: string };
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "cargo",
    detectorVersion: 1,
    detect: detectCargo,
    isCacheableName: (name) => /^[a-z][a-z0-9-]{0,63}$/.test(name),
    runtime,
    probeDefinitions() {
      const scope = root();
      return cargoProbeDefinitions("root" in scope ? [scope.root] : []);
    },
    async inspectCurrent(names, probe, signal) {
      const scope = root();
      return "root" in scope ? inspectRoot(scope.root, names, probe, signal) : { status: "unknown", reason: scope.reason };
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "cargo" || !isLocalPath(expected.scope)) return { status: "unknown", identity, reason: "Invalid cargo fingerprint." };
      const result = await inspectRoot(expected.scope, [expected.normalizedName], probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && inspection.fingerprint.executable !== expected.executable) {
        return { status: "unknown", identity, reason: "The cargo executable changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint, installedAt }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const id = crateId(fingerprint);
      if (!id) return manual("Unverified cargo package identity.");
      const { result, timestamp } = evidence.command.call;
      const receipt = result.cargoReceipt;
      if (receipt && cargoTailInstall(evidence.command.call.command) && (receipt.name !== id.name || receipt.version !== id.version
        || receipt.binary !== join(fingerprint.scope, "bin", id.name)
        || !fingerprint.instanceId?.startsWith(id.name + ":") || fingerprint.instanceId.includes("|")
        || installedAt === null || !Number.isFinite(installedAt) || installedAt < timestamp || installedAt - timestamp > 30 * 60_000)) {
        return manual("Cargo’s install result does not match this binary, version, root or time.");
      }
      if (!cratesIo.has(id.sourceId)) return manual("Installed from a path, git repository or alternate registry; review manually.");
      if (evidence.uncertainty.includes("execution") && !evidence.command.context.sudo
        && cargoTailInstall(evidence.command.call.command) === id.name
        && /^[A-Za-z0-9_./+-]+$/.test(fingerprint.scope) && exactVersion.test(id.version)) {
        return { kind: "manual", reason: "Cargo’s success message was not recorded.",
          displayCommand: `cargo uninstall --root ${fingerprint.scope} -- ${id.name}@${id.version}` };
      }
      if (evidence.manager !== "cargo" || evidence.normalizedName !== fingerprint.normalizedName || evidence.manualOnly
        || evidence.uncertainty.length || !detectCargo(evidence.command).some((item) => !item.manualOnly
          && item.normalizedName === fingerprint.normalizedName && item.requestedVersion === evidence.requestedVersion)) {
        return manual("Unverified cargo installation evidence.");
      }
      if (evidence.requestedVersion !== undefined && evidence.requestedVersion !== id.version) {
        return manual("The requested cargo version does not verify the installed version.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: cargoUninstallArgs(fingerprint.scope, id.name, id.version) };
    },
    describeSource(evidence, selector) {
      if (cargoTailInstall(evidence.command.call.command)) return evidence.command.call.command;
      const version = typeof selector === "object" ? `@${selector.exact}` : selector === "redacted" ? "@<selector redacted>" : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}cargo install ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "cargo") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: cargoProbeDefinitions([fingerprint.scope]) });
      const run = createTrustedCommandRunner(trusted);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateCargoPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "cargo", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const cargoAdapter = createCargoAdapter();
