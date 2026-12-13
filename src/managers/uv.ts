import { delimiter, dirname, isAbsolute, join, normalize } from "node:path";
import { homedir } from "node:os";
import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

// Scope: `uv tool install` only. `uv pip ...` (issue #26) and `uvx` / `uv tool run` are deliberately not matched.

const packageName = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,211}[A-Za-z0-9])?$/;
const exactVersion = /^[0-9][A-Za-z0-9.!+_-]{0,127}$/;
const exeName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** Values the trusted runner accepts for extra environment entries (no spaces). */
const envPath = /^\/[A-Za-z0-9._/=:+-]{0,254}$/;
const textualOverride = /\b(?:UV_[A-Z_]+|XDG_DATA_HOME|XDG_BIN_HOME|XDG_CONFIG_HOME|HOME)\s*=/;
const allowedRoots = ["/usr", "/usr/local", "/opt/homebrew"];

/** PEP 503 normalization; uv names tool folders and listings this way. */
export const normalizeUvTool = (name: string) => name.toLowerCase().replace(/[._-]+/g, "-");
export const isUvCacheableName = (name: string) => /^[a-z0-9](?:[a-z0-9-]{0,211}[a-z0-9])?$/.test(name);

/** Global flags for every probe and the uninstall: local state only, no downloads, no user/project configuration. */
const uvFlags = ["--offline", "--no-python-downloads", "--no-config", "--color", "never"] as const;

// ---- detection (pure) ------------------------------------------------------

const booleanFlags = new Set(["--force", "-q", "--quiet", "-v", "--verbose", "--no-progress", "--reinstall", "-U", "--upgrade",
  "--no-build", "--compile-bytecode", "--no-compile-bytecode", "--no-cache", "-n", "--managed-python", "--no-managed-python",
  "--native-tls", "--no-sources", "--refresh", "--no-config", "--offline", "--no-python-downloads"]);
const valueFlags = new Set(["--with", "--python", "-p", "--python-preference", "--python-downloads", "--color", "--prerelease",
  "--resolution", "--link-mode", "--index-strategy"]);
const sourceFlags = new Set(["--index", "--default-index", "--index-url", "-i", "--extra-index-url", "--find-links", "-f"]);
const sourceBooleanFlags = new Set(["--no-index"]);

type Spec = { readonly name: string; readonly normalizedName: string; readonly version?: string };

/** `name`, `name==1.2.3`, `name>=1,<2`, `name[extra]` and, for the positional only, `name@1.2.3`. */
function parseSpec(raw: string, allowAt: boolean): Spec | undefined {
  if (!raw || raw.startsWith("-") || /[\\/:]/.test(raw) || /\.(?:whl|zip|tgz|tar\.gz)$/i.test(raw)) return undefined;
  let text = raw;
  let atVersion: string | undefined;
  const at = text.indexOf("@");
  if (at !== -1) {
    if (!allowAt) return undefined;
    atVersion = text.slice(at + 1);
    text = text.slice(0, at);
    if (atVersion !== "latest" && !exactVersion.test(atVersion)) return undefined;
  }
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[([A-Za-z0-9._-]+(?:,[A-Za-z0-9._-]+)*)\])?\s*(.*)$/.exec(text);
  if (!match || !packageName.test(match[1])) return undefined;
  const normalizedName = normalizeUvTool(match[1]);
  if (!isUvCacheableName(normalizedName)) return undefined;
  const selector = match[3];
  if (atVersion !== undefined) {
    if (selector) return undefined;
    return atVersion === "latest" ? { name: match[1], normalizedName } : { name: match[1], normalizedName, version: atVersion };
  }
  if (!selector) return { name: match[1], normalizedName };
  const pinned = /^===?\s*([^\s,;]+)$/.exec(selector);
  if (pinned && exactVersion.test(pinned[1])) return { name: match[1], normalizedName, version: pinned[1] };
  if (!/^(?:~=|!=|<=|>=|<|>)\s*[^\s;]+(?:\s*,\s*(?:~=|!=|<=|>=|<|>)\s*[^\s;]+)*$/.test(selector)) return undefined;
  return { name: match[1], normalizedName, version: selector.replaceAll(/\s+/g, "") };
}

export function detectUv(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (argv[0] !== "uv" || argv[1] !== "tool" || argv[2] !== "install" || call.result.isError
    || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  let sourceRisk = Object.keys(context.scopeOverrides).length > 0 || textualOverride.test(call.command ?? "");
  let from: Spec | undefined;
  let positional: string | undefined;
  let options = true;
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (flag === "--from") {
        const value = inline ?? argv[++i];
        const parsed = value === undefined ? undefined : parseSpec(value, false);
        if (!parsed || from) return [];
        from = parsed;
        continue;
      }
      if (booleanFlags.has(flag) && inline === undefined) continue;
      if (sourceBooleanFlags.has(flag) && inline === undefined) { sourceRisk = true; continue; }
      if (!valueFlags.has(flag) && !sourceFlags.has(flag)) return [];
      const value = inline ?? argv[++i];
      if (value === undefined || value === "") return [];
      if (sourceFlags.has(flag)) sourceRisk = true;
      continue;
    }
    if (positional !== undefined) return [];
    positional = arg;
  }
  if (positional === undefined) return [];
  const spec = parseSpec(positional, true);
  if (!spec) return [];
  // uv refuses a --from requirement for a different package; treat that and a doubled selector as ambiguous.
  if (from && (from.normalizedName !== spec.normalizedName || (spec.version !== undefined && from.version !== undefined))) return [];
  const requested = spec.version ?? from?.version;
  return [{
    manager: "uv", command, requestedName: spec.name, normalizedName: spec.normalizedName,
    ...(requested === undefined ? {} : { requestedVersion: requested }),
    identity: null, uncertainty,
    manualOnly: context.sudo || uncertainty.length > 0 || sourceRisk,
  }];
}

// ---- inventory ---------------------------------------------------------------

type Listed = { readonly name: string; readonly version: string; readonly executables: readonly string[] };

/** Parses plain `uv tool list`; undefined for anything unexpected. */
export function parseUvToolList(stdout: string): Map<string, Listed> | undefined {
  const rows = new Map<string, Listed>();
  let current: { name: string; version: string; executables: string[] } | undefined;
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const head = /^([A-Za-z0-9][A-Za-z0-9._-]{0,211}) v(\S+)$/.exec(line);
    if (head) {
      const key = normalizeUvTool(head[1]);
      if (!isUvCacheableName(key) || !exactVersion.test(head[2]) || rows.has(key)) return undefined;
      current = { name: head[1], version: head[2], executables: [] };
      rows.set(key, current);
      continue;
    }
    const exe = /^- (\S+)$/.exec(line);
    if (!exe || !current || !exeName.test(exe[1])) return undefined;
    current.executables.push(exe[1]);
  }
  return rows;
}

const pathLine = (stdout: string) => /^[^\n]+\n?$/.test(stdout) && isLocalPath(stdout.trim());

export function uvProbeDefinitions(): ProbeDefinition[] {
  const none = (args: readonly string[]) => (parameters: readonly string[]) => parameters.length === 0 ? args : undefined;
  return [
    { id: "uv.tool-list", program: "uv", offline: true, args: none([...uvFlags, "tool", "list"]),
      validateOutput: (stdout) => parseUvToolList(stdout) !== undefined },
    { id: "uv.tool-dir", program: "uv", offline: true, args: none([...uvFlags, "tool", "dir"]), validateOutput: pathLine },
    { id: "uv.tool-bin-dir", program: "uv", offline: true, args: none([...uvFlags, "tool", "dir", "--bin"]), validateOutput: pathLine },
  ];
}

export type UvHome = { readonly toolDir: string; readonly binDir: string };

/** Resolve the tool and executable homes from Pi's own environment only, never from transcripts. */
export function defaultUvHome(env: NodeJS.ProcessEnv = process.env): UvHome | { readonly reason: string } {
  const home = env.HOME || homedir();
  const toolDir = env.UV_TOOL_DIR || (env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "uv", "tools") : join(home, ".local", "share", "uv", "tools"));
  const binDir = env.UV_TOOL_BIN_DIR || env.XDG_BIN_HOME || join(home, ".local", "bin");
  for (const path of [toolDir, binDir]) {
    if (!isAbsolute(path) || normalize(path) !== path || !envPath.test(path) || !isLocalPath(path)) {
      return { reason: "The uv tool directory is not a plain absolute path." };
    }
  }
  return { toolDir, binDir };
}

type Reply = { readonly stdout: string; readonly executable: string; readonly executableStamp?: string };

async function inspectHome(names: readonly string[], home: UvHome, probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const replies: Reply[] = [];
  for (const id of ["uv.tool-dir", "uv.tool-bin-dir", "uv.tool-list"]) {
    const reply = await probe.run({ id, parameters: [] }, signal);
    if (reply.status !== "ok") return { status: "unknown", reason: `${id}: ${reply.reason}` };
    replies.push(reply);
  }
  const [dir, bin, list] = replies;
  if (dir.stdout.trim() !== home.toolDir || bin.stdout.trim() !== home.binDir) {
    return { status: "unknown", reason: "uv reports a different tool home than the one Pi resolved." };
  }
  if (new Set(replies.map((reply) => reply.executable)).size !== 1) return { status: "unknown", reason: "uv executable changed during inspection." };
  const listed = parseUvToolList(list.stdout);
  if (!listed) return { status: "unknown", reason: "Unreadable uv tool list output." };
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = { manager: "uv", scope: home.toolDir, normalizedName };
    const folder = join(home.toolDir, normalizedName);
    let info: Stats | undefined;
    let missing = false;
    try { info = await lstat(folder); } catch (error) { missing = (error as NodeJS.ErrnoException).code === "ENOENT"; }
    const entry = listed.get(normalizedName);
    if (!entry) {
      // uv skips malformed tools in its listing, so absence also needs the tool folder to be missing.
      inspections.push(missing ? { status: "absent", identity }
        : { status: "unknown", identity, reason: "A tool folder exists that uv did not list." });
      continue;
    }
    let verified = false;
    try { verified = !!info && info.isDirectory() && !info.isSymbolicLink() && await realpath(folder) === folder; } catch { /* unknown below */ }
    if (!info || !verified) {
      inspections.push({ status: "unknown", identity, reason: "The listed tool folder is missing, linked or replaced." });
      continue;
    }
    const executables = [...entry.executables].sort();
    const fingerprint: InstallFingerprint = {
      ...identity, version: entry.version, executable: list.executable, location: folder,
      ...(list.executableStamp ? { executableStamp: list.executableStamp } : {}),
      immutableId: `uv-tool|${home.binDir}|${executables.join(",")}`,
      instanceId: `${info.dev}:${info.ino}:${info.ctimeMs}:${info.mtimeMs}|${entry.version}`,
    };
    inspections.push({ status: "installed", fingerprint, installedAt: info.mtimeMs });
  }
  return { status: "ok", scope: home.toolDir, inspections };
}

// ---- trusted runtime ------------------------------------------------------------

/** Pinned uv from well-known install roots; never a project or user shim found elsewhere on PATH. */
export async function uvRuntime(home: UvHome, env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  const user = env.HOME || homedir();
  const roots = [...allowedRoots, join(user, ".local", "bin"), join(user, ".cargo", "bin")];
  const path = (env.PATH ?? "").split(delimiter).filter((item) => isAbsolute(item));
  for (const bin of [...new Set([...path, ...roots.filter((root) => root.endsWith("/bin")), "/opt/homebrew/bin", "/usr/local/bin"])]) {
    try {
      const executable = await realpath(join(bin, "uv"));
      if (!(await stat(executable)).isFile()) continue;
      const root = roots.find((candidate) => executable === candidate || executable.startsWith(`${candidate}/`));
      if (!root) continue;
      return {
        trustedRoots: [await realpath(root)], binDirectories: [await realpath(dirname(executable))],
        extraEnv: { UV_TOOL_DIR: home.toolDir, UV_TOOL_BIN_DIR: home.binDir, UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never", UV_NO_CONFIG: "1", UV_NO_PROGRESS: "1" },
      };
    } catch { /* try the next trusted location */ }
  }
  return undefined;
}

// ---- planning and removal ------------------------------------------------------

function uvId(fingerprint: InstallFingerprint) {
  const match = /^uv-tool\|(\/[^|]+)\|([^|]*)$/.exec(fingerprint.immutableId ?? "");
  return fingerprint.manager === "uv" && match && isUvCacheableName(fingerprint.normalizedName) && isLocalPath(fingerprint.scope)
    && isLocalPath(match[1]) && fingerprint.location === join(fingerprint.scope, fingerprint.normalizedName) && Boolean(fingerprint.instanceId)
    && fingerprint.version && match[2].split(",").every((exe) => exeName.test(exe)) ? { binDir: match[1] } : undefined;
}

export const uvUninstallArgs = (name: string) => [...uvFlags, "tool", "uninstall", "--", name];

export const validateUvPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const args = uvUninstallArgs(fingerprint.normalizedName);
  return !!uvId(fingerprint) && approved.get(fingerprint.scope) === fingerprint.executable
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "") && plan.kind === "argv" && plan.executable === fingerprint.executable
    && plan.args.length === args.length && args.every((arg, i) => plan.args[i] === arg);
};

export function createUvAdapter({ home = () => defaultUvHome(), runtime }: {
  readonly home?: () => UvHome | { readonly reason: string };
  readonly runtime?: (home: UvHome) => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const resolveRuntime = runtime ?? ((resolved: UvHome) => uvRuntime(resolved));
  const trusted = async () => { const resolved = home(); return "reason" in resolved ? undefined : resolveRuntime(resolved); };
  const adapter: ManagerAdapter = {
    id: "uv",
    detectorVersion: 1,
    detect: detectUv,
    isCacheableName: isUvCacheableName,
    runtime: trusted,
    probeDefinitions: uvProbeDefinitions,
    async inspectCurrent(names, probe, signal) {
      const resolved = home();
      return "reason" in resolved ? { status: "unknown", reason: resolved.reason } : inspectHome(names, resolved, probe, signal);
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      const id = uvId(expected);
      if (expected.manager !== "uv" || !id) return { status: "unknown", identity, reason: "Invalid uv fingerprint." };
      const resolved = home();
      if ("reason" in resolved) return { status: "unknown", identity, reason: resolved.reason };
      if (resolved.toolDir !== expected.scope || resolved.binDir !== id.binDir) {
        return { status: "unknown", identity, reason: "The uv tool home changed." };
      }
      const result = await inspectHome([expected.normalizedName], resolved, probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && (inspection.fingerprint.executable !== expected.executable
        || inspection.fingerprint.immutableId !== expected.immutableId || inspection.fingerprint.instanceId !== expected.instanceId)) {
        return { status: "unknown", identity, reason: "The uv tool changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      if (!uvId(fingerprint)) return manual("Unverified uv tool identity.");
      const detected = detectUv(evidence.command).find((item) => !item.manualOnly && item.normalizedName === fingerprint.normalizedName
        && item.requestedVersion === evidence.requestedVersion);
      if (!detected || evidence.manager !== "uv" || evidence.normalizedName !== fingerprint.normalizedName || evidence.manualOnly
        || evidence.uncertainty.length) return manual("Unverified uv installation evidence.");
      if (evidence.requestedVersion !== undefined && evidence.requestedVersion !== fingerprint.version) {
        return manual("The requested uv version does not verify the installed version.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: uvUninstallArgs(fingerprint.normalizedName) };
    },
    describeSource(evidence, selector) {
      const version = typeof selector === "object" ? `==${selector.exact}` : selector === "redacted" ? "<specifier redacted>" : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}uv tool install ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const id = uvId(fingerprint);
      const resolved = home();
      // Only act when Pi's current tool home is exactly the one that was reviewed.
      if (!id || "reason" in resolved || resolved.toolDir !== fingerprint.scope || resolved.binDir !== id.binDir) return undefined;
      const options = await resolveRuntime(resolved);
      if (!options) return undefined;
      const probe = createInventoryProbe({ ...options, definitions: uvProbeDefinitions() });
      const run = createTrustedCommandRunner(options);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateUvPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "uv", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const uvAdapter = createUvAdapter();
