import { delimiter, dirname, isAbsolute, relative, sep } from "node:path";
import { realpath, stat } from "node:fs/promises";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

const distribution = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,211}[A-Za-z0-9])?$/;
const exactVersion = /^[0-9][A-Za-z0-9.!+_-]{0,127}$/;
const allowedRuntimeRoots = ["/usr", "/usr/local", "/opt/homebrew", "/Library/Developer/CommandLineTools", "/Library/Frameworks/Python.framework"];

/** PEP 503 normalization used by pip and importlib.metadata. */
export const normalizeDistribution = (name: string) => name.toLowerCase().replace(/[._-]+/g, "-");
export const isPipCacheableName = (name: string) => /^[a-z0-9](?:[a-z0-9-]{0,211}[a-z0-9])?$/.test(name);

type PipInvocation = { readonly user: boolean; readonly evidence: readonly InstallEvidence[] };

const booleanFlags = new Set([
  "--user", "-U", "--upgrade", "--force-reinstall", "-I", "--ignore-installed", "--ignore-requires-python", "--no-deps",
  "--pre", "--no-build-isolation", "--use-pep517", "--no-use-pep517", "--compile", "--no-compile", "--no-warn-script-location",
  "--no-warn-conflicts", "--prefer-binary", "--require-hashes", "--no-clean", "--no-cache-dir", "--disable-pip-version-check",
  "--no-input", "-q", "--quiet", "-v", "--verbose",
]);
const valueFlags = new Set([
  "--upgrade-strategy", "--platform", "--python-version", "--implementation", "--abi", "--root-user-action", "--progress-bar",
  "--config-settings", "-C", "--global-option", "--install-option", "--index-url", "-i", "--extra-index-url",
  "--find-links", "-f", "--trusted-host", "--cert", "--client-cert", "--proxy", "--timeout", "--retries",
]);
booleanFlags.add("--no-index");
const rejectedFlags = new Set([
  "-r", "--requirement", "-e", "--editable", "--target", "-t", "--prefix", "--root", "--src", "--break-system-packages",
]);

function pipArgv(command: ParsedCommand): readonly string[] | undefined {
  const { argv } = command;
  if (argv[0] === "pip" || argv[0] === "pip3") return argv.slice(1);
  if ((argv[0] === "python" || argv[0] === "python3") && argv[1] === "-m" && argv[2] === "pip") return argv.slice(3);
  return undefined;
}

export function parseSpecifier(raw: string): { name: string; normalizedName: string; requestedVersion?: string } | undefined {
  if (!raw || raw.startsWith("-") || raw.includes("/") || raw.includes("\\") || raw.includes(":") || raw.includes("@")
    || /\.(?:whl|zip|tgz|tar\.gz)$/i.test(raw)) return undefined;
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[([A-Za-z0-9._-]+(?:,[A-Za-z0-9._-]+)*)\])?\s*(.*)$/.exec(raw);
  if (!match || !distribution.test(match[1])) return undefined;
  const normalizedName = normalizeDistribution(match[1]);
  if (!isPipCacheableName(normalizedName)) return undefined;
  const selector = match[3];
  if (!selector) return { name: match[1], normalizedName };
  const pinned = /^===?\s*([^\s,;]+)$/.exec(selector);
  if (pinned && exactVersion.test(pinned[1])) return { name: match[1], normalizedName, requestedVersion: pinned[1] };
  if (!/^(?:~=|!=|<=|>=|<|>)\s*[^\s;]+(?:\s*,\s*(?:~=|!=|<=|>=|<|>)\s*[^\s;]+)*$/.test(selector)) return undefined;
  return { name: match[1], normalizedName, requestedVersion: selector.replaceAll(/\s+/g, "") };
}

function parsePip(command: ParsedCommand): PipInvocation | undefined {
  const args = pipArgv(command);
  if (!args || args[0] !== "install" || command.call.result.isError
    || (command.call.result.exitCode !== null && command.call.result.exitCode !== 0)) return undefined;
  if (command.context.virtualEnv || command.argv[0]?.includes("/")) return undefined;
  if (Object.keys(command.context.scopeOverrides).some((key) => key === "VIRTUAL_ENV" || key === "PIP_TARGET" || key === "PIP_PREFIX")) return undefined;
  let user = false;
  let options = true;
  const specs: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (rejectedFlags.has(flag)) return undefined;
      if (booleanFlags.has(flag) && inline === undefined) { if (flag === "--user") user = true; continue; }
      if (!valueFlags.has(flag)) return undefined;
      const value = inline ?? args[++i];
      if (value === undefined || value === "") return undefined;
      continue;
    }
    specs.push(arg);
  }
  if (!specs.length) return undefined;
  const parsed = specs.map(parseSpecifier);
  if (parsed.some((item) => item === undefined)) return undefined;
  const sourceRisk = Object.keys(command.context.scopeOverrides).length > 0;
  return {
    user,
    evidence: parsed.map((item) => ({
      manager: "pip", command, requestedName: item!.name, normalizedName: item!.normalizedName,
      ...(item!.requestedVersion === undefined ? {} : { requestedVersion: item!.requestedVersion }),
      identity: null, uncertainty: command.uncertainty,
      manualOnly: command.context.sudo || command.uncertainty.length > 0 || sourceRisk,
    })),
  };
}

export function detectPip(command: ParsedCommand): readonly InstallEvidence[] {
  return parsePip(command)?.evidence ?? [];
}

export type PipInventoryRow = {
  readonly normalizedName: string;
  readonly name: string;
  readonly version: string;
  readonly location: string;
  readonly metadata: string;
  readonly scope: "user" | "system";
  readonly mtimeMs: number;
  readonly instance: string;
};
export type PipInventory = {
  readonly schema: 1;
  readonly interpreter: string;
  readonly pythonVersion: string;
  readonly virtualEnvironment: boolean;
  readonly externallyManaged: boolean;
  readonly pipAvailable: boolean;
  readonly complete: boolean;
  readonly distributions: readonly PipInventoryRow[];
};

// This fixed script performs a read-only scan of dist-info directories in the
// selected interpreter's system and user schemes. It never imports installed packages.
export const pipInventoryScript = String.raw`import json, os, re, site, sys, sysconfig
from pathlib import Path
norm=lambda s: re.sub(r"[-_.]+", "-", s).lower()
base=Path(sys.base_prefix).resolve()
stdlib=Path(sysconfig.get_path("stdlib")).resolve()
# The runner uses a disposable HOME. Resolve the account site without
# processing .pth files or enabling imports from the user's packages.
import pwd
os.environ["HOME"]=pwd.getpwuid(os.getuid()).pw_dir
user=site.getusersitepackages()
users=[user] if isinstance(user,str) else list(user or [])
roots=[]
for kind, values in (("system", [sysconfig.get_path("purelib"), sysconfig.get_path("platlib"), *site.getsitepackages()]), ("user", users)):
  for raw in values:
    if not raw: continue
    p=Path(raw).expanduser().resolve()
    if p.is_absolute() and (kind,str(p)) not in roots: roots.append((kind,str(p)))
rows=[]; complete=True
for kind, raw in roots:
  root=Path(raw)
  if not root.exists(): continue
  try: entries=list(root.iterdir())
  except OSError: complete=False; continue
  for meta in entries:
    if meta.name.endswith(".egg-info"): complete=False
    if not meta.name.endswith(".dist-info"): continue
    try:
      if meta.is_symlink() or not meta.is_dir() or meta.resolve().parent != root: complete=False; continue
      with (meta/"METADATA").open("r",encoding="utf-8",errors="strict") as handle: data=handle.read(1048577)
      if len(data)>1048576: complete=False; continue
      name=next((x[6:].strip() for x in data.splitlines() if x.startswith("Name: ")),None)
      version=next((x[9:].strip() for x in data.splitlines() if x.startswith("Version: ")),None)
      if not name or not version: complete=False; continue
      st=meta.stat()
      rows.append({"normalizedName":norm(name),"name":name,"version":version,"location":str(root),"metadata":str(meta),"scope":kind,"mtimeMs":st.st_mtime_ns/1000000,"instance":f"{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}:{st.st_mtime_ns}:{st.st_size}"})
    except (OSError,UnicodeError): complete=False
pip_available=False
for kind, raw in roots:
  main=Path(raw)/"pip"/"__main__.py"
  try:
    if kind=="system" and main.is_file() and not main.is_symlink(): pip_available=True
  except OSError: pass
out={"schema":1,"interpreter":str(Path(sys.executable).resolve()),"pythonVersion":sys.version.split()[0],"virtualEnvironment":Path(sys.prefix).resolve()!=base,"externallyManaged":(stdlib/"EXTERNALLY-MANAGED").is_file(),"pipAvailable":pip_available,"complete":complete,"distributions":rows}
print(json.dumps(out,separators=(",",":"),sort_keys=True))`;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function parsePipInventory(stdout: string): PipInventory | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return undefined; }
  const data = record(value);
  if (data?.schema !== 1 || typeof data.interpreter !== "string" || !isLocalPath(data.interpreter)
    || typeof data.pythonVersion !== "string" || typeof data.virtualEnvironment !== "boolean"
    || typeof data.externallyManaged !== "boolean" || typeof data.pipAvailable !== "boolean"
    || typeof data.complete !== "boolean" || !Array.isArray(data.distributions)) return undefined;
  const distributions: PipInventoryRow[] = [];
  for (const value of data.distributions) {
    const row = record(value);
    if (!row || typeof row.name !== "string" || typeof row.normalizedName !== "string" || normalizeDistribution(row.name) !== row.normalizedName
      || !isPipCacheableName(row.normalizedName) || typeof row.version !== "string" || !row.version || row.version.length > 256
      || typeof row.location !== "string" || !isLocalPath(row.location) || typeof row.metadata !== "string" || !isLocalPath(row.metadata)
      || (row.scope !== "user" && row.scope !== "system") || typeof row.mtimeMs !== "number" || !Number.isFinite(row.mtimeMs)
      || typeof row.instance !== "string" || !/^\d+:\d+:\d+:\d+:\d+$/.test(row.instance)) return undefined;
    const rel = relative(row.location, row.metadata);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !row.metadata.endsWith(".dist-info")) return undefined;
    distributions.push(row as PipInventoryRow);
  }
  return { schema: 1, interpreter: data.interpreter, pythonVersion: data.pythonVersion,
    virtualEnvironment: data.virtualEnvironment, externallyManaged: data.externallyManaged, pipAvailable: data.pipAvailable,
    complete: data.complete, distributions };
}

export function pipProbeDefinitions(): ProbeDefinition[] {
  return [{
    id: "pip.inventory", program: "python3", offline: true,
    args: (parameters) => parameters.length === 0 ? ["-I", "-S", "-c", pipInventoryScript] : undefined,
    validateOutput: (stdout) => parsePipInventory(stdout) !== undefined,
  }];
}

async function inspectInterpreter(names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const reply = await probe.run({ id: "pip.inventory", parameters: [] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `python pip inventory: ${reply.reason}` };
  const data = parsePipInventory(reply.stdout);
  if (!data || data.interpreter !== reply.executable) return { status: "unknown", reason: "Python inventory did not match the selected interpreter." };
  if (data.virtualEnvironment) return { status: "unknown", reason: "The selected Python belongs to a virtual environment." };
  const scope = reply.executable;
  const grouped = new Map<string, PipInventoryRow[]>();
  for (const row of data.distributions) grouped.set(row.normalizedName, [...grouped.get(row.normalizedName) ?? [], row]);
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = { manager: "pip", scope, normalizedName };
    const rows = grouped.get(normalizedName) ?? [];
    if (rows.length > 1) {
      inspections.push({ status: "unknown", identity, reason: "Multiple distributions with this name are visible to the interpreter." });
      continue;
    }
    const row = rows[0];
    if (!row) {
      inspections.push(data.complete ? { status: "absent", identity }
        : { status: "unknown", identity, reason: "Python metadata inventory was incomplete." });
      continue;
    }
    const fingerprint: InstallFingerprint = {
      ...identity, executable: reply.executable, location: row.location, version: row.version,
      ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      immutableId: `${row.scope}|${data.externallyManaged ? "managed" : "unmanaged"}|${data.pipAvailable ? "pip" : "no-pip"}|${row.metadata}`,
      instanceId: `${row.instance}|${row.version}|${row.location}`,
    };
    inspections.push({ status: "installed", fingerprint, installedAt: row.mtimeMs });
  }
  return { status: "ok", scope, inspections };
}

function pipId(fingerprint: InstallFingerprint) {
  const match = /^(user|system)\|(managed|unmanaged)\|(pip|no-pip)\|(.+\.dist-info)$/.exec(fingerprint.immutableId ?? "");
  return fingerprint.manager === "pip" && match && isPipCacheableName(fingerprint.normalizedName)
    && fingerprint.scope === fingerprint.executable && isLocalPath(fingerprint.scope) && isLocalPath(fingerprint.location)
    && isLocalPath(match[4]) && fingerprint.instanceId
    ? { scope: match[1] as "user" | "system", externallyManaged: match[2] === "managed", pipAvailable: match[3] === "pip", metadata: match[4] } : undefined;
}

// -I hides user distributions. Load system pip first, then make only the
// verified metadata directory visible without running user site startup hooks.
// Older pip snapshots its working set on import. Register the site with that
// backend directly; newer importlib-based pip discovers metadata on sys.path.
const userPip = "import sys; from pip._internal.cli.main import main; site=sys.argv.pop(1); pkg=sys.modules.get('pip._vendor.pkg_resources'); pkg.working_set.add_entry(site) if pkg else sys.path.append(site); sys.exit(main())";
export const pipUninstallArgs = (name: string, userSite?: string) => [
  ...(userSite ? ["-I", "-c", userPip, userSite] : ["-I", "-m", "pip"]),
  "--disable-pip-version-check", "--no-input", "uninstall", "-y", "--", name,
];

export const validatePipPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const id = pipId(fingerprint);
  const args = pipUninstallArgs(fingerprint.normalizedName, id?.scope === "user" ? fingerprint.location : undefined);
  return !!id && !id.externallyManaged && id.pipAvailable && approved.get(fingerprint.scope) === fingerprint.executable
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "") && Boolean(fingerprint.instanceId)
    && plan.kind === "argv" && plan.executable === fingerprint.executable && plan.args.length === args.length
    && args.every((arg, index) => plan.args[index] === arg);
};

/** Resolve only a system Python from well-known roots; never trust a project or user shim. */
export async function systemPythonRuntime(env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  const path = (env.PATH ?? "").split(delimiter).filter((item) => isAbsolute(item));
  // /usr/bin/python3 is a launcher on macOS, not the interpreter it starts.
  const bins = [...new Set([...path, "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]
    .map(bin => process.platform === "darwin" && bin === "/usr/bin" ? "/Library/Developer/CommandLineTools/usr/bin" : bin))];
  for (const bin of bins) {
    try {
      const executable = await realpath(`${bin}/python3`);
      if (!(await stat(executable)).isFile()) continue;
      const root = allowedRuntimeRoots.find((candidate) => executable === candidate || executable.startsWith(`${candidate}/`));
      if (!root) continue;
      const canonicalBin = await realpath(dirname(executable));
      return { trustedRoots: [root], binDirectories: [canonicalBin] };
    } catch { /* try the next trusted location */ }
  }
  return undefined;
}

export function createPipAdapter({ runtime = () => systemPythonRuntime() }: {
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "pip",
    detectorVersion: 1,
    detect: detectPip,
    isCacheableName: isPipCacheableName,
    runtime,
    probeDefinitions: pipProbeDefinitions,
    inspectCurrent: inspectInterpreter,
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "pip" || expected.scope !== expected.executable || !isLocalPath(expected.scope)) {
        return { status: "unknown", identity, reason: "Invalid pip fingerprint." };
      }
      const result = await inspectInterpreter([expected.normalizedName], probe, signal);
      if (result.status !== "ok" || result.scope !== expected.scope) {
        return { status: "unknown", identity, reason: result.status === "unknown" ? result.reason : "The Python interpreter changed." };
      }
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && (inspection.fingerprint.immutableId !== expected.immutableId
        || inspection.fingerprint.instanceId !== expected.instanceId)) {
        return { status: "unknown", identity, reason: "The installed distribution metadata changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const id = pipId(fingerprint);
      if (!id) return manual("Unverified Python distribution metadata.");
      if (id.externallyManaged) return manual("This interpreter is externally managed; review its package-manager guidance manually.");
      if (!id.pipAvailable) return manual("The verified interpreter does not expose a system pip module for offline uninstall.");
      const parsed = parsePip(evidence.command);
      const detected = parsed?.evidence.find((item) => item.normalizedName === fingerprint.normalizedName
        && item.requestedVersion === evidence.requestedVersion && !item.manualOnly);
      if (!detected || evidence.manager !== "pip" || evidence.normalizedName !== fingerprint.normalizedName
        || evidence.manualOnly || evidence.uncertainty.length) return manual("Unverified pip installation evidence.");
      if ((parsed!.user ? "user" : "system") !== id.scope) return manual("The install command and current distribution scope do not match.");
      if (evidence.requestedVersion !== undefined && evidence.requestedVersion !== fingerprint.version) {
        return manual("The requested pip version does not verify the installed version.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: pipUninstallArgs(fingerprint.normalizedName, id.scope === "user" ? fingerprint.location : undefined) };
    },
    describeSource(evidence, selector) {
      const parsed = parsePip(evidence.command);
      const version = typeof selector === "object" ? `==${selector.exact}` : selector === "redacted" ? "<specifier redacted>" : "";
      const user = parsed?.user ? " --user" : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}python3 -m pip install${user} ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "pip") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: pipProbeDefinitions() });
      const run = createTrustedCommandRunner(trusted);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validatePipPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "python3", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const pipAdapter = createPipAdapter();
