import { constants, realpathSync, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

const tokenPart = /^[A-Za-z0-9][A-Za-z0-9+\-.@_]{0,63}$/;
const cacheable = /^(formula|cask)\/[a-z0-9][a-z0-9+\-.@_]{0,63}(?:\/[a-z0-9][a-z0-9+\-.@_]{0,63}){0,2}$/;
const coreTap = "homebrew/core";
const brewOfflineEnv = {
  HOMEBREW_NO_AUTO_UPDATE: "1",
  HOMEBREW_NO_ANALYTICS: "1",
  HOMEBREW_NO_GITHUB_API: "1",
  HOMEBREW_NO_INSTALL_CLEANUP: "1",
  HOMEBREW_NO_ENV_HINTS: "1",
} as const;

const booleanFlags = new Set([
  "--formula", "--formulae", "--cask", "--casks", "-f", "--force", "--overwrite", "-q", "--quiet", "-v", "--verbose",
  "-d", "--debug", "--display-times", "--keep-tmp", "--skip-cask-deps", "--require-sha", "--quarantine", "--no-quarantine",
]);
const sourceFlags = new Set(["--HEAD", "--fetch-HEAD", "-s", "--build-from-source", "--build-bottle", "--ignore-dependencies"]);
const scopeFlags = new Set([
  "--cc", "--env", "--appdir", "--fontdir", "--colorpickerdir", "--prefpanedir", "--qlplugindir", "--mdimporterdir",
  "--dictionarydir", "--servicedir", "--input-methoddir", "--internet-plugindir", "--audio-unit-plugindir",
  "--vst-plugindir", "--vst3-plugindir", "--screen-saverdir", "--language",
]);
const rejectFlags = new Set(["-n", "--dry-run", "--only-dependencies", "--interactive", "-i", "--git", "--bottle"]);

export const brewUninstallArgs = (kind: "formula" | "cask", name: string) =>
  ["uninstall", `--${kind}`, "--quiet", "--", name];

export function parseBrewName(normalizedName: string): { kind: "formula" | "cask"; token: string; leaf: string } | undefined {
  const match = cacheable.exec(normalizedName);
  if (!match) return undefined;
  const token = normalizedName.slice(match[1].length + 1);
  const leaf = token.slice(token.lastIndexOf("/") + 1);
  return { kind: match[1] as "formula" | "cask", token, leaf };
}

export const isBrewCacheableName = (name: string) => cacheable.test(name);

function kindLabel(kind: "formula" | "cask" | undefined) {
  return kind === "cask" ? "cask" : "formula";
}

export function detectBrew(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (basename(argv[0] ?? "") !== "brew" || argv[1] !== "install" || call.result.isError
    || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  let kind: "formula" | "cask" | undefined;
  let sourceRisk = false;
  let scopeRisk = Object.keys(context.scopeOverrides).some((key) => key === "HOMEBREW_PREFIX" || key === "HOMEBREW_CELLAR");
  let options = true;
  const specs: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (rejectFlags.has(flag)) return [];
      if (booleanFlags.has(flag) && inline === undefined) {
        if (flag === "--cask" || flag === "--casks") {
          if (kind === "formula") return [];
          kind = "cask";
        }
        if (flag === "--formula" || flag === "--formulae") {
          if (kind === "cask") return [];
          kind = "formula";
        }
        continue;
      }
      if (sourceFlags.has(flag) && inline === undefined) { sourceRisk = true; continue; }
      if (!scopeFlags.has(flag)) return [];
      const value = inline ?? argv[++i];
      if (value === undefined || value === "") return [];
      scopeRisk = true;
      continue;
    }
    specs.push(arg);
  }
  if (!specs.length) return [];
  const evidence: InstallEvidence[] = [];
  for (const spec of specs) {
    const parts = spec.split("/");
    if (!parts.length || parts.length > 3 || parts.some((part) => !tokenPart.test(part))) return [];
    const token = parts.map((part) => part.toLowerCase()).join("/");
    evidence.push({
      manager: "brew", command, requestedName: spec, normalizedName: `${kindLabel(kind)}/${token}`,
      identity: null, uncertainty,
      manualOnly: context.sudo || uncertainty.length > 0 || sourceRisk || scopeRisk || kind === "cask",
    });
  }
  return evidence;
}

type FormulaReceipt = {
  readonly version: string;
  readonly tap: string;
  readonly spec: string;
  readonly time: number | null;
  readonly dependents: readonly string[];
  readonly stats: Stats;
};

type CaskReceipt = {
  readonly version: string;
  readonly time: number | null;
  readonly unsafe: boolean;
  readonly stats: Stats;
};

async function readJson(path: string): Promise<unknown | "missing" | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024) return undefined;
      return JSON.parse(await file.readFile("utf8"));
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return undefined;
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 256 ? value : undefined;
}

async function listKegs(cellar: string, leaf: string): Promise<string[] | undefined> {
  try {
    const entries = await readdir(join(cellar, leaf), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return undefined;
  }
}

async function readFormulaReceipt(prefix: string, leaf: string, version: string): Promise<FormulaReceipt | undefined> {
  const keg = join(prefix, "Cellar", leaf, version);
  const data = await readJson(join(keg, "INSTALL_RECEIPT.json"));
  if (data === "missing" || data === undefined || data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  const source = (data as { source?: unknown }).source;
  if (source === null || typeof source !== "object" || Array.isArray(source)) return undefined;
  const tap = stringField((source as { tap?: unknown }).tap);
  const spec = stringField((source as { spec?: unknown }).spec);
  const time = (data as { time?: unknown }).time;
  const deps = (data as { runtime_dependencies?: unknown }).runtime_dependencies;
  if (!tap || !spec) return undefined;
  const dependents = Array.isArray(deps)
    ? deps.flatMap((item) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
      const name = stringField((item as { full_name?: unknown }).full_name);
      return name && (item as { declared_directly?: unknown }).declared_directly === true ? [name] : [];
    })
    : [];
  try {
    const stats = await lstat(keg);
    if (!stats.isDirectory()) return undefined;
    return {
      version, tap, spec, dependents, stats,
      time: typeof time === "number" && Number.isFinite(time) ? time * 1000 : null,
    };
  } catch { return undefined; }
}

const unsafeCaskKeys = new Set(["uninstall", "zap", "pkg", "installer", "uninstall_preflight", "uninstall_postflight", "preflight", "postflight", "postflight_steps"]);

async function readCaskReceipt(prefix: string, leaf: string): Promise<CaskReceipt | "missing" | undefined> {
  const room = join(prefix, "Caskroom", leaf);
  const data = await readJson(join(room, ".metadata", "INSTALL_RECEIPT.json"));
  if (data === "missing") return "missing";
  if (data === undefined || data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  let versionsOnDisk: string[] | undefined;
  try {
    const entries = await readdir(room, { withFileTypes: true });
    versionsOnDisk = entries.filter((entry) => entry.isDirectory() && entry.name !== ".metadata").map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return undefined;
  }
  if (!versionsOnDisk || versionsOnDisk.length !== 1) return undefined;
  const artifacts = (data as { uninstall_artifacts?: unknown }).uninstall_artifacts;
  const blocks = (data as { uninstall_flight_blocks?: unknown }).uninstall_flight_blocks === true;
  let unsafe = blocks;
  if (Array.isArray(artifacts)) {
    for (const item of artifacts) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) { unsafe = true; break; }
      for (const key of Object.keys(item)) if (unsafeCaskKeys.has(key)) unsafe = true;
    }
  } else if (artifacts !== undefined) unsafe = true;
  const time = (data as { time?: unknown }).time;
  try {
    const stats = await lstat(room);
    return {
      version: versionsOnDisk[0], unsafe, stats,
      time: typeof time === "number" && Number.isFinite(time) ? time * 1000 : null,
    };
  } catch { return undefined; }
}

type LoadedFormula = FormulaReceipt & { readonly ambiguous?: boolean };

async function loadFormulaeStrict(prefix: string): Promise<Map<string, LoadedFormula> | undefined> {
  const cellar = join(prefix, "Cellar");
  let names: string[];
  try { names = (await readdir(cellar, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    return undefined;
  }
  const rows = new Map<string, LoadedFormula>();
  for (const leaf of names) {
    const kegs = await listKegs(cellar, leaf);
    if (!kegs) return undefined;
    if (kegs.length === 0) continue;
    if (kegs.length !== 1) {
      rows.set(leaf, { version: kegs.sort().join(","), tap: "multiple-kegs", spec: "unknown", time: null, dependents: [], stats: await lstat(join(cellar, leaf)), ambiguous: true });
      continue;
    }
    const receipt = await readFormulaReceipt(prefix, leaf, kegs[0]);
    if (!receipt) {
      rows.set(leaf, { version: kegs[0], tap: "missing-receipt", spec: "unknown", time: null, dependents: [], stats: await lstat(join(cellar, leaf)), ambiguous: true });
      continue;
    }
    rows.set(leaf, receipt);
  }
  return rows;
}

function requiredBy(formulae: Map<string, LoadedFormula>, leaf: string): boolean {
  for (const [name, receipt] of formulae) {
    if (name === leaf) continue;
    if (receipt.dependents.some((dep) => dep === leaf || dep.endsWith(`/${leaf}`))) return true;
  }
  return false;
}

export function brewProbeDefinitions(): ProbeDefinition[] {
  return [{
    id: "brew.prefix", program: "brew", offline: true,
    args: (parameters) => parameters.length === 0 ? ["--prefix"] : undefined,
    validateOutput: (stdout) => isLocalPath(stdout.trim()) && !stdout.trim().includes("\n"),
  }];
}

function instanceId(stats: Stats, extra: string) {
  return `${extra}:${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
}

async function inspectPrefix(prefix: string, names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const reply = await probe.run({ id: "brew.prefix", parameters: [] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `brew --prefix: ${reply.reason}` };
  if (reply.stdout.trim() !== prefix) return { status: "unknown", reason: "Homebrew prefix does not match the trusted prefix." };
  const formulae = await loadFormulaeStrict(prefix);
  if (!formulae) return { status: "unknown", reason: "Unreadable Homebrew Cellar receipts." };
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const parsed = parseBrewName(normalizedName);
    const identity = { manager: "brew", scope: prefix, normalizedName };
    if (!parsed) {
      inspections.push({ status: "unknown", identity, reason: "Unsupported Homebrew name." });
      continue;
    }
    if (parsed.kind === "cask") {
      const cask = await readCaskReceipt(prefix, parsed.leaf);
      if (cask === "missing") { inspections.push({ status: "absent", identity }); continue; }
      if (!cask) { inspections.push({ status: "unknown", identity, reason: "Cask receipt is missing, ambiguous or unreadable." }); continue; }
      const fingerprint: InstallFingerprint = {
        ...identity, version: cask.version, executable: reply.executable, location: join(prefix, "Caskroom", parsed.leaf),
        ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
        immutableId: `cask ${parsed.leaf} ${cask.version}`,
        instanceId: instanceId(cask.stats, cask.unsafe ? "unsafe" : "cask"),
      };
      inspections.push({ status: "installed", fingerprint, installedAt: cask.time });
      continue;
    }
    const formula = formulae.get(parsed.leaf);
    if (!formula) { inspections.push({ status: "absent", identity }); continue; }
    if (formula.ambiguous || (parsed.token.includes("/") && formula.tap !== parsed.token.slice(0, parsed.token.lastIndexOf("/")))) {
      inspections.push({ status: "unknown", identity, reason: "Multiple kegs, a missing receipt, or a tap mismatch." });
      continue;
    }
    const fingerprint: InstallFingerprint = {
      ...identity, version: formula.version, executable: reply.executable,
      location: join(prefix, "Cellar", parsed.leaf, formula.version),
      ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      immutableId: `formula ${formula.tap} ${parsed.leaf} ${formula.version} ${formula.spec}`,
      instanceId: instanceId(formula.stats, requiredBy(formulae, parsed.leaf) ? "required" : "formula"),
    };
    inspections.push({ status: "installed", fingerprint, installedAt: formula.time });
  }
  return { status: "ok", scope: prefix, inspections };
}

const knownPrefixes = ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"];

export function defaultBrewPrefix(env: NodeJS.ProcessEnv = process.env): { prefix: string } | { reason: string } {
  const raw = env.HOMEBREW_PREFIX || knownPrefixes.find((path) => {
    try { return realpathSync(join(path, "bin", "brew")); } catch { return false; }
  });
  if (!raw) return { reason: "Homebrew is not installed in a known prefix." };
  if (!isAbsolute(raw)) return { reason: "HOMEBREW_PREFIX is not an absolute path." };
  let prefix: string;
  try { prefix = realpathSync(raw); } catch { prefix = resolve(raw); }
  return isLocalPath(prefix) ? { prefix } : { reason: "Unsupported Homebrew prefix path." };
}

export async function brewRuntime(env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  const scope = defaultBrewPrefix(env);
  if (!("prefix" in scope)) return undefined;
  try {
    const bin = await realpath(join(scope.prefix, "bin"));
    if (!(await stat(join(bin, "brew"))).isFile()) return undefined;
    return { trustedRoots: [scope.prefix], binDirectories: [bin], extraEnv: brewOfflineEnv };
  } catch { return undefined; }
}

function brewId(fingerprint: InstallFingerprint) {
  const parsed = parseBrewName(fingerprint.normalizedName);
  const formula = /^formula (\S+) (\S+) (\S+) (\S+)$/.exec(fingerprint.immutableId ?? "");
  if (!parsed || fingerprint.manager !== "brew") return undefined;
  if (parsed.kind === "cask") return { ...parsed, tap: "", spec: "", required: false };
  if (!formula || formula[2] !== parsed.leaf || formula[3] !== fingerprint.version) return undefined;
  return { ...parsed, tap: formula[1], spec: formula[4], required: fingerprint.instanceId?.startsWith("required:") === true };
}

export const validateBrewPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const id = brewId(fingerprint);
  return !!id && id.kind === "formula" && id.tap === coreTap && id.spec === "stable" && !id.required
    && approved.get(fingerprint.scope) === fingerprint.executable
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "") && Boolean(fingerprint.instanceId)
    && fingerprint.location === join(fingerprint.scope, "Cellar", id.leaf, fingerprint.version ?? "")
    && plan.kind === "argv" && plan.executable === fingerprint.executable
    && brewUninstallArgs("formula", id.leaf).every((arg, i) => plan.args[i] === arg)
    && plan.args.length === brewUninstallArgs("formula", id.leaf).length;
};

export function createBrewAdapter({ prefix = () => defaultBrewPrefix(), runtime = () => brewRuntime() }: {
  readonly prefix?: () => { prefix: string } | { reason: string };
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "brew",
    detectorVersion: 1,
    detect: detectBrew,
    isCacheableName: isBrewCacheableName,
    runtime,
    probeDefinitions: brewProbeDefinitions,
    async inspectCurrent(names, probe, signal) {
      const scope = prefix();
      return "prefix" in scope ? inspectPrefix(scope.prefix, names, probe, signal) : { status: "unknown", reason: scope.reason };
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "brew" || !isLocalPath(expected.scope)) return { status: "unknown", identity, reason: "Invalid Homebrew fingerprint." };
      const result = await inspectPrefix(expected.scope, [expected.normalizedName], probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && inspection.fingerprint.executable !== expected.executable) {
        return { status: "unknown", identity, reason: "The brew executable changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const id = brewId(fingerprint);
      if (!id) return manual("Unverified Homebrew package identity.");
      if (id.kind === "cask") return manual("Casks may run uninstall scripts or touch shared application directories; review manually.");
      if (id.tap !== coreTap || id.spec !== "stable") return manual("Installed from a tap, HEAD or non-stable spec; review manually.");
      if (id.required) return manual("Other installed formulae declare this as a dependency.");
      if (evidence.manager !== "brew" || evidence.normalizedName !== fingerprint.normalizedName || evidence.manualOnly
        || evidence.uncertainty.length || !detectBrew(evidence.command).some((item) => !item.manualOnly
          && item.normalizedName === fingerprint.normalizedName)) {
        return manual("Unverified Homebrew installation evidence.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: brewUninstallArgs("formula", id.leaf) };
    },
    describeSource(evidence, selector) {
      const parsed = parseBrewName(evidence.normalizedName);
      const token = parsed?.token ?? evidence.normalizedName;
      const version = typeof selector === "object" ? `@${selector.exact}` : selector === "redacted" ? "@<selector redacted>" : "";
      const cask = parsed?.kind === "cask" ? "--cask " : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}brew install ${cask}${displayText(token)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "brew") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: brewProbeDefinitions() });
      const run = createTrustedCommandRunner(trusted);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateBrewPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "brew", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const brewAdapter = createBrewAdapter();
