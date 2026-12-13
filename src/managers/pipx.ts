import { existsSync, realpathSync, type Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

const distribution = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,211}[A-Za-z0-9])?$/;
const exactVersion = /^[0-9][A-Za-z0-9.!+_-]{0,127}$/;
const suffixName = /^[a-z0-9._@-]{1,32}$/;
const venvName = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,254}$/;
const safePath = /^[A-Za-z0-9._/+-]{1,1024}$/;
const allowedRuntimeRoots = ["/opt/homebrew", "/usr/local", "/usr"];

/** PEP 503 normalization, which pipx applies to the package part of a venv name. */
export const normalizePipxPackage = (name: string) => name.toLowerCase().replace(/[._-]+/g, "-");
/** A pipx environment name is the canonical package name plus the optional (lowercase) suffix. */
export const isPipxCacheableName = (name: string) =>
  /^[a-z0-9](?:[a-z0-9-]{0,211}[a-z0-9])?(?:[@._-][a-z0-9._@-]{0,31})?$/.test(name);

// ---- detection (pure) ------------------------------------------------------

const booleanFlags = new Set(["-v", "--verbose", "-q", "--quiet"]);
/** Flags that change where or how the environment is built; detected, but never removable. */
const manualBooleanFlags = new Set(["-f", "--force", "--global"]);
const valueFlags = new Set(["--suffix", "--python", "--pip-args"]);
const riskyPipArgs = new Set(["-i", "--index-url", "--extra-index-url", "-f", "--find-links", "-e", "--editable", "-r", "--requirement",
  "--target", "-t", "--prefix", "--root", "--src", "--no-index"]);
const manualOnlyOverrides = ["PIPX_HOME", "PIPX_BIN_DIR", "PIPX_MAN_DIR", "PIPX_GLOBAL_HOME", "PIPX_GLOBAL_BIN_DIR", "PIPX_GLOBAL_MAN_DIR", "PIPX_DEFAULT_PYTHON"];

function parseSpec(raw: string): { name: string; version?: string } | undefined {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*?)(?:==([^\s=<>~!;,@:/\\[\]]+))?$/.exec(raw);
  if (!match || !distribution.test(match[1]) || !isPipxCacheableName(normalizePipxPackage(match[1]))) return undefined;
  if (match[2] !== undefined && !exactVersion.test(match[2])) return undefined;
  return { name: match[1], ...(match[2] === undefined ? {} : { version: match[2] }) };
}

/** Returns true when --pip-args names an option that redirects sources or targets. */
function pipArgsRisk(value: string): boolean | undefined {
  const tokens = value.split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 16) return undefined;
  let risk = false;
  for (const token of tokens) {
    const match = /^(--?[A-Za-z][A-Za-z0-9-]*)(?:=([A-Za-z0-9._+-]{1,64}))?$/.exec(token);
    if (!match) return undefined;
    if (riskyPipArgs.has(match[1])) risk = true;
  }
  return risk;
}

export function detectPipx(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (argv[0] !== "pipx" || (argv[1] !== "install" && argv[1] !== "inject") || call.result.isError
    || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  const inject = argv[1] === "inject";
  let manual = context.sudo || uncertainty.length > 0 || inject
    || Object.keys(context.scopeOverrides).some((key) => key === "HOME" || key.startsWith("PIPX_") || key.startsWith("PIP_"));
  let suffix = "";
  let options = true;
  const specs: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (inline === undefined && booleanFlags.has(flag)) continue;
      if (inline === undefined && manualBooleanFlags.has(flag)) { manual = true; continue; }
      if (!valueFlags.has(flag) || inject) return [];
      const value = inline ?? argv[++i];
      if (value === undefined || value === "" || value.startsWith("-") && flag !== "--pip-args") return [];
      if (flag === "--suffix") {
        if (!suffixName.test(value)) return [];
        suffix = value;
      } else if (flag === "--python") {
        if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(value)) return [];
      } else {
        const risk = pipArgsRisk(value);
        if (risk === undefined) return [];
        if (risk) manual = true;
      }
      continue;
    }
    specs.push(arg);
  }
  if (inject) {
    // `pipx inject <venv> <package>...`: the first operand names the host environment.
    const [host, ...packages] = specs;
    if (!host || !venvName.test(host) || !packages.length) return [];
    specs.splice(0, specs.length, ...packages);
  }
  if (!specs.length || (suffix && specs.length > 1)) return [];
  const evidence: InstallEvidence[] = [];
  for (const spec of specs) {
    const parsed = parseSpec(spec);
    if (!parsed) return [];
    const normalizedName = `${normalizePipxPackage(parsed.name)}${suffix}`;
    if (!isPipxCacheableName(normalizedName)) return [];
    evidence.push({
      manager: "pipx", command, requestedName: parsed.name, normalizedName,
      ...(parsed.version === undefined ? {} : { requestedVersion: parsed.version }),
      identity: null, uncertainty, manualOnly: manual,
    });
  }
  return evidence;
}

// ---- inventory ---------------------------------------------------------------

export type PipxVenv = {
  readonly venv: string;
  readonly package: string;
  readonly suffix: string;
  readonly version: string;
  readonly pythonVersion: string;
  readonly source: "index" | "other";
  readonly injected: readonly string[];
};
export type PipxList = { readonly specVersion: string; readonly venvs: ReadonlyMap<string, PipxVenv | "invalid"> };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Parses `pipx list --json`. Undefined when the document is unexpected; single malformed venvs become "invalid". */
export function parsePipxList(stdout: string): PipxList | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return undefined; }
  const data = record(value);
  const venvs = record(data?.venvs);
  if (!data || typeof data.pipx_spec_version !== "string" || !venvs) return undefined;
  const rows = new Map<string, PipxVenv | "invalid">();
  for (const [name, raw] of Object.entries(venvs)) {
    if (!venvName.test(name)) return undefined;
    const metadata = record(record(raw)?.metadata);
    const main = record(metadata?.main_package);
    const injected = record(metadata?.injected_packages);
    if (!main || !injected || typeof main.package !== "string" || typeof main.package_version !== "string" || !main.package_version
      || main.package_version.length > 128 || typeof main.suffix !== "string" || typeof main.package_or_url !== "string"
      || typeof metadata?.python_version !== "string" || !distribution.test(main.package) || (main.suffix !== "" && !suffixName.test(main.suffix))
      || normalizePipxPackage(main.package) + main.suffix !== name || !Object.keys(injected).every((key) => distribution.test(key))) {
      rows.set(name, "invalid");
      continue;
    }
    rows.set(name, {
      venv: name, package: normalizePipxPackage(main.package), suffix: main.suffix, version: main.package_version,
      pythonVersion: metadata.python_version.slice(0, 64),
      source: normalizePipxPackage(main.package_or_url) === normalizePipxPackage(main.package) ? "index" : "other",
      injected: Object.keys(injected).map(normalizePipxPackage).sort(),
    });
  }
  return { specVersion: data.pipx_spec_version, venvs: rows };
}

export type PipxHome = { readonly home: string; readonly custom: boolean; readonly binDir: string; readonly manDir: string };

/** pipx's default home for this process. Layouts this adapter cannot model are reported, never guessed. */
export function defaultPipxHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): PipxHome | { reason: string } {
  const customHome = env.PIPX_HOME || undefined;
  const bin = env.PIPX_BIN_DIR || join(home, ".local", "bin");
  const man = env.PIPX_MAN_DIR || join(home, ".local", "share", "man");
  const custom = Boolean(customHome || env.PIPX_BIN_DIR || env.PIPX_MAN_DIR || env.PIPX_GLOBAL_HOME || env.PIPX_GLOBAL_BIN_DIR);
  const raw = customHome ?? join(home, ".local", "pipx");
  if (!isAbsolute(raw) || !isAbsolute(bin) || !isAbsolute(man)) return { reason: "A pipx directory variable is not an absolute path." };
  if (!customHome) {
    for (const other of [join(env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share"), "pipx"),
      join(home, "Library", "Application Support", "pipx")]) {
      if (existsSync(other) && !existsSync(raw)) return { reason: "pipx uses a non-default home layout this adapter does not manage." };
    }
  }
  let canonical: string;
  try { canonical = realpathSync(raw); } catch { canonical = resolve(raw); }
  return isLocalPath(canonical) && safePath.test(canonical) && safePath.test(bin) && safePath.test(man)
    ? { home: canonical, custom, binDir: resolve(bin), manDir: resolve(man) } : { reason: "Unsupported pipx home path." };
}

export function pipxProbeDefinitions(homes: readonly string[]): ProbeDefinition[] {
  const approved = new Set(homes.filter(isLocalPath));
  return [{
    id: "pipx.list", program: "pipx", offline: true,
    args: (parameters) => parameters.length === 1 && approved.has(parameters[0]) ? ["list", "--json"] : undefined,
    validateOutput: (stdout) => parsePipxList(stdout) !== undefined,
  }];
}

async function venvDirectories(home: string): Promise<Map<string, Stats> | "missing" | undefined> {
  const root = join(home, "venvs");
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
    const found = new Map<string, Stats>();
    for (const entry of await readdir(root)) {
      const item = await lstat(join(root, entry));
      if (item.isDirectory() || item.isSymbolicLink()) found.set(entry, item);
    }
    return found;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined;
  }
}

/** Inspect one pipx home. Absence requires an agreeing listing and venv directory. */
async function inspectHome(home: PipxHome, names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const scope = home.home;
  const dirs = await venvDirectories(scope);
  if (dirs === undefined) return { status: "unknown", reason: "The pipx environment directory is unreadable." };
  const identityOf = (normalizedName: string) => ({ manager: "pipx", scope, normalizedName });
  // `pipx list` creates its home directories, so a missing home or venvs directory is answered without running it.
  if (dirs === "missing") {
    return { status: "ok", scope, inspections: names.map((name) => ({ status: "absent" as const, identity: identityOf(name) })) };
  }
  const reply = await probe.run({ id: "pipx.list", parameters: [scope] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `pipx list: ${reply.reason}` };
  const list = parsePipxList(reply.stdout);
  if (!list) return { status: "unknown", reason: "Unreadable pipx inventory." };
  const hostsOf = new Map<string, string[]>();
  for (const row of list.venvs.values()) if (row !== "invalid") for (const item of row.injected) hostsOf.set(item, [...hostsOf.get(item) ?? [], row.venv]);
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = identityOf(normalizedName);
    const unknown = (reason: string): Inspection => ({ status: "unknown", identity, reason });
    const row = list.venvs.get(normalizedName);
    const dir = dirs.get(normalizedName);
    if (row === "invalid") { inspections.push(unknown("pipx metadata for this environment is unreadable.")); continue; }
    if (!row) {
      if (dir) inspections.push(unknown("An environment directory exists that pipx did not list."));
      else if (hostsOf.has(normalizedName)) inspections.push(unknown(`Installed only as an injected package of ${hostsOf.get(normalizedName)!.join(", ")}.`));
      else if ([...list.venvs.values()].some((other) => other !== "invalid" && other.package + other.suffix === normalizedName)) {
        inspections.push(unknown("A different environment provides this package."));
      } else inspections.push({ status: "absent", identity });
      continue;
    }
    if (!dir || !dir.isDirectory() || dir.isSymbolicLink()) { inspections.push(unknown("The pipx environment directory is missing or replaced.")); continue; }
    const kind = row.injected.length ? "injected" : "plain";
    const fingerprint: InstallFingerprint = {
      ...identity, version: row.version, executable: reply.executable, location: join(scope, "venvs", row.venv),
      ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      immutableId: `${row.venv}|${row.package}|${row.suffix || "-"}|${row.source}|${kind}|${home.custom ? "custom" : "default"}`,
      instanceId: `${dir.dev}:${dir.ino}:${dir.birthtimeMs}|${row.version}|${row.pythonVersion}|${row.injected.join(",")}`,
    };
    inspections.push({ status: "installed", fingerprint, installedAt: dir.mtimeMs });
  }
  return { status: "ok", scope, inspections };
}

// ---- trusted runtime ----------------------------------------------------------

/** Resolve pipx only from well-known roots; never a project or user shim. */
export async function pipxRuntime(env: NodeJS.ProcessEnv = process.env, home?: PipxHome): Promise<TrustedCommandOptions | undefined> {
  const settings = home ?? defaultPipxHome(env);
  if ("reason" in settings) return undefined;
  const user = join(homedir(), ".local");
  const roots = [...allowedRuntimeRoots, user];
  const path = (env.PATH ?? "").split(delimiter).filter((item) => isAbsolute(item));
  for (const bin of new Set([...path, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(user, "bin")])) {
    try {
      const executable = await realpath(join(bin, "pipx"));
      if (!(await stat(executable)).isFile()) continue;
      const directory = await realpath(bin);
      const root = roots.find((candidate) => (executable === candidate || executable.startsWith(`${candidate}/`))
        && (directory === candidate || directory.startsWith(`${candidate}/`)));
      if (!root) continue;
      return {
        trustedRoots: [await realpath(root)], binDirectories: [directory],
        extraEnv: {
          PIPX_HOME: settings.home, PIPX_BIN_DIR: settings.binDir, PIPX_MAN_DIR: settings.manDir,
          PIP_NO_INDEX: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1", PIPX_USE_EMOJI: "false",
        },
      };
    } catch { /* try the next trusted location */ }
  }
  return undefined;
}

// ---- planning and removal ------------------------------------------------------

function pipxId(fingerprint: InstallFingerprint) {
  const match = /^([A-Za-z0-9][A-Za-z0-9._@-]{0,254})\|([a-z0-9-]+)\|(-|[a-z0-9._@-]{1,32})\|(index|other)\|(plain|injected)\|(default|custom)$/.exec(fingerprint.immutableId ?? "");
  if (!match || fingerprint.manager !== "pipx" || match[1] !== fingerprint.normalizedName || !isPipxCacheableName(match[1])
    || match[2] + (match[3] === "-" ? "" : match[3]) !== match[1] || !isLocalPath(fingerprint.scope)
    || fingerprint.location !== join(fingerprint.scope, "venvs", match[1])) return undefined;
  return { venv: match[1], source: match[4], kind: match[5], home: match[6] };
}

export const pipxUninstallArgs = (venv: string) => ["uninstall", venv];

export const validatePipxPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const id = pipxId(fingerprint);
  return !!id && id.home === "default" && id.kind === "plain" && id.source === "index"
    && approved.get(fingerprint.scope) === fingerprint.executable && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "")
    && Boolean(fingerprint.instanceId) && plan.kind === "argv" && plan.executable === fingerprint.executable
    && plan.args.length === 2 && pipxUninstallArgs(id.venv).every((arg, index) => plan.args[index] === arg);
};

export function createPipxAdapter({ home = () => defaultPipxHome(), runtime }: {
  readonly home?: () => PipxHome | { reason: string };
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const resolveRuntime = runtime ?? (async () => {
    const settings = home();
    return "reason" in settings ? undefined : pipxRuntime(process.env, settings);
  });
  const adapter: ManagerAdapter = {
    id: "pipx",
    detectorVersion: 1,
    detect: detectPipx,
    isCacheableName: isPipxCacheableName,
    runtime: resolveRuntime,
    probeDefinitions() {
      const settings = home();
      return pipxProbeDefinitions("reason" in settings ? [] : [settings.home]);
    },
    async inspectCurrent(names, probe, signal) {
      const settings = home();
      return "reason" in settings ? { status: "unknown", reason: settings.reason } : inspectHome(settings, names, probe, signal);
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      const settings = home();
      if (expected.manager !== "pipx" || !isLocalPath(expected.scope) || "reason" in settings || settings.home !== expected.scope) {
        return { status: "unknown", identity, reason: "Invalid or changed pipx home." };
      }
      const result = await inspectHome(settings, [expected.normalizedName], probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && (inspection.fingerprint.executable !== expected.executable
        || inspection.fingerprint.immutableId !== expected.immutableId || inspection.fingerprint.instanceId !== expected.instanceId)) {
        return { status: "unknown", identity, reason: "The pipx environment changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const id = pipxId(fingerprint);
      if (!id) return manual("Unverified pipx environment identity.");
      if (id.home === "custom") return manual("pipx uses a custom home or bin directory; review manually.");
      if (id.kind === "injected") return manual("This environment contains injected packages that uninstall would also remove.");
      if (id.source === "other") return manual("Installed from a path, URL or other source; review manually.");
      const detected = evidence.manager === "pipx" && !evidence.manualOnly && evidence.uncertainty.length === 0
        && evidence.normalizedName === fingerprint.normalizedName
        && detectPipx(evidence.command).some((item) => !item.manualOnly && item.normalizedName === evidence.normalizedName
          && item.requestedVersion === evidence.requestedVersion);
      if (!detected) return manual("Unverified pipx installation evidence.");
      if (evidence.requestedVersion !== undefined && evidence.requestedVersion !== fingerprint.version) {
        return manual("The requested pipx version does not verify the installed version.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: pipxUninstallArgs(id.venv) };
    },
    describeSource(evidence, selector) {
      const version = typeof selector === "object" ? `==${selector.exact}` : selector === "redacted" ? "==<specifier redacted>" : "";
      const inject = evidence.command.argv[1] === "inject";
      return `${evidence.command.context.sudo ? "sudo " : ""}pipx ${inject ? "inject" : "install"} ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await resolveRuntime();
      if (!trusted || fingerprint.manager !== "pipx") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: pipxProbeDefinitions([fingerprint.scope]) });
      const run = createTrustedCommandRunner(trusted);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validatePipxPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "pipx", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const pipxAdapter = createPipxAdapter();
