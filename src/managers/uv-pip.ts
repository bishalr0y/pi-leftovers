import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import { isPipCacheableName, parseSpecifier, parsePipInventory, pipProbeDefinitions, systemPythonRuntime, type PipInventoryRow } from "./pip.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

// Scope: `uv pip install --system` only. `uv tool ...` is the "uv" adapter; a plain `uv pip install` targets a project
// or virtual environment that cannot be identified from a transcript, so it yields no evidence.

const textualOverride = /\b(?:UV_[A-Z_]+|VIRTUAL_ENV|PIP_[A-Z_]+|XDG_[A-Z_]+|HOME)\s*=/;
const uvRoots = ["/usr", "/usr/local", "/opt/homebrew"];
/** Global flags for every uv invocation: local state only, no downloads, no user/project configuration. */
const uvFlags = ["--offline", "--no-python-downloads", "--no-config", "--color", "never"] as const;

// ---- detection (pure) ------------------------------------------------------

const booleanFlags = new Set(["--system", "-U", "--upgrade", "--reinstall", "--no-deps", "--pre", "--no-build-isolation",
  "--compile-bytecode", "--no-compile-bytecode", "--no-cache", "-q", "--quiet", "-v", "--verbose", "--no-progress", "--strict",
  "--offline", "--no-config", "--refresh", "--native-tls", "--no-build"]);
const valueFlags = new Set(["--prerelease", "--resolution", "--index-strategy", "--link-mode", "--python-platform", "--python-version",
  "--color"]);
const sourceFlags = new Set(["--index", "--default-index", "--index-url", "-i", "--extra-index-url", "--find-links", "-f"]);

export function detectUvPip(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (argv[0] !== "uv" || argv[1] !== "pip" || argv[2] !== "install" || call.result.isError
    || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  if (context.virtualEnv || Object.keys(context.scopeOverrides).some((key) => key === "VIRTUAL_ENV" || key === "PIP_TARGET"
    || key === "PIP_PREFIX" || key === "UV_PROJECT_ENVIRONMENT")) return [];
  let system = false;
  let sourceRisk = Object.keys(context.scopeOverrides).length > 0 || textualOverride.test(call.command ?? "");
  let options = true;
  const specs: string[] = [];
  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (booleanFlags.has(flag) && inline === undefined) { if (flag === "--system") system = true; continue; }
      if (flag === "--no-index" && inline === undefined) { sourceRisk = true; continue; }
      // Explicit interpreters, targets, prefixes, requirement files, editables and --break-system-packages are not modelled.
      if (!valueFlags.has(flag) && !sourceFlags.has(flag)) return [];
      const value = inline ?? argv[++i];
      if (value === undefined || value === "") return [];
      if (sourceFlags.has(flag)) sourceRisk = true;
      continue;
    }
    specs.push(arg);
  }
  if (!system || !specs.length) return [];
  const parsed = specs.map(parseSpecifier);
  if (parsed.some((item) => item === undefined)) return [];
  return parsed.map((item) => ({
    manager: "uv-pip", command, requestedName: item!.name, normalizedName: item!.normalizedName,
    ...(item!.requestedVersion === undefined ? {} : { requestedVersion: item!.requestedVersion }),
    identity: null, uncertainty, manualOnly: context.sudo || uncertainty.length > 0 || sourceRisk,
  }));
}

// ---- inventory ---------------------------------------------------------------

export function uvPipProbeDefinitions(): ProbeDefinition[] {
  return [
    ...pipProbeDefinitions(),
    // The interpreter uv itself would use for --system; compared with the interpreter whose metadata was read.
    { id: "uv-pip.python", program: "uv", offline: true,
      args: (parameters) => parameters.length === 0 ? [...uvFlags, "python", "find", "--system"] : undefined,
      validateOutput: (stdout) => /^[^\n]+\n?$/.test(stdout) && isLocalPath(stdout.trim()) },
  ];
}

async function inspect(names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const found = await probe.run({ id: "uv-pip.python", parameters: [] }, signal);
  if (found.status !== "ok") return { status: "unknown", reason: `uv python find: ${found.reason}` };
  const inventory = await probe.run({ id: "pip.inventory", parameters: [] }, signal);
  if (inventory.status !== "ok") return { status: "unknown", reason: `python metadata inventory: ${inventory.reason}` };
  const data = parsePipInventory(inventory.stdout);
  if (!data) return { status: "unknown", reason: "Unreadable Python metadata inventory." };
  if (found.stdout.trim() !== data.interpreter) return { status: "unknown", reason: "uv selects a different system interpreter than the one inspected." };
  if (data.virtualEnvironment) return { status: "unknown", reason: "The selected Python belongs to a virtual environment." };
  const scope = data.interpreter;
  const grouped = new Map<string, PipInventoryRow[]>();
  for (const row of data.distributions) grouped.set(row.normalizedName, [...grouped.get(row.normalizedName) ?? [], row]);
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = { manager: "uv-pip", scope, normalizedName };
    const rows = grouped.get(normalizedName) ?? [];
    if (rows.length > 1) { inspections.push({ status: "unknown", identity, reason: "Multiple distributions with this name are visible to the interpreter." }); continue; }
    const row = rows[0];
    if (!row) {
      inspections.push(data.complete ? { status: "absent", identity } : { status: "unknown", identity, reason: "Python metadata inventory was incomplete." });
      continue;
    }
    const fingerprint: InstallFingerprint = {
      ...identity, executable: found.executable, location: row.location, version: row.version,
      ...(found.executableStamp ? { executableStamp: found.executableStamp } : {}),
      immutableId: `uv-pip|${row.scope}|${data.externallyManaged ? "managed" : "unmanaged"}|${inventory.executableStamp ?? "-"}|${row.metadata}`,
      instanceId: `${row.instance}|${row.version}|${row.location}`,
    };
    inspections.push({ status: "installed", fingerprint, installedAt: row.mtimeMs });
  }
  return { status: "ok", scope, inspections };
}

// ---- trusted runtime ------------------------------------------------------------

/** System Python plus a pinned uv, both from well-known roots. Python comes first so uv and the metadata probe see the same interpreter. */
export async function uvPipRuntime(env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  const python = await systemPythonRuntime(env);
  if (!python) return undefined;
  const user = env.HOME || homedir();
  const roots = [...uvRoots, join(user, ".local", "bin"), join(user, ".cargo", "bin")];
  const path = (env.PATH ?? "").split(delimiter).filter((item) => isAbsolute(item));
  for (const bin of [...new Set([...path, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", ...roots.filter((root) => root.endsWith("/bin"))])]) {
    try {
      const executable = await realpath(join(bin, "uv"));
      if (!(await stat(executable)).isFile()) continue;
      const root = roots.find((candidate) => executable === candidate || executable.startsWith(`${candidate}/`));
      if (!root) continue;
      const uvBin = await realpath(dirname(executable));
      return {
        trustedRoots: [...new Set([...python.trustedRoots, await realpath(root)])],
        binDirectories: [...new Set([...python.binDirectories, uvBin])],
        extraEnv: { UV_OFFLINE: "1", UV_PYTHON_DOWNLOADS: "never", UV_NO_CONFIG: "1", UV_NO_PROGRESS: "1" },
      };
    } catch { /* try the next trusted location */ }
  }
  return undefined;
}

// ---- planning and removal ------------------------------------------------------

function uvPipId(fingerprint: InstallFingerprint) {
  const match = /^uv-pip\|(system|user)\|(managed|unmanaged)\|([a-f0-9]{64}|-)\|(\/.+\.dist-info)$/.exec(fingerprint.immutableId ?? "");
  return fingerprint.manager === "uv-pip" && match && isPipCacheableName(fingerprint.normalizedName) && isLocalPath(fingerprint.scope)
    && isLocalPath(fingerprint.location) && isLocalPath(match[4]) && Boolean(fingerprint.instanceId)
    ? { scope: match[1] as "system" | "user", externallyManaged: match[2] === "managed" } : undefined;
}

export const uvPipUninstallArgs = (name: string) => [...uvFlags, "pip", "uninstall", "--system", "--", name];

export const validateUvPipPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const id = uvPipId(fingerprint);
  const args = uvPipUninstallArgs(fingerprint.normalizedName);
  return !!id && id.scope === "system" && !id.externallyManaged && approved.get(fingerprint.scope) === fingerprint.executable
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "") && plan.kind === "argv" && plan.executable === fingerprint.executable
    && plan.args.length === args.length && args.every((arg, index) => plan.args[index] === arg);
};

export function createUvPipAdapter({ runtime = () => uvPipRuntime() }: {
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "uv-pip",
    detectorVersion: 1,
    detect: detectUvPip,
    isCacheableName: isPipCacheableName,
    runtime,
    probeDefinitions: uvPipProbeDefinitions,
    inspectCurrent: inspect,
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "uv-pip" || !isLocalPath(expected.scope)) return { status: "unknown", identity, reason: "Invalid uv pip fingerprint." };
      const result = await inspect([expected.normalizedName], probe, signal);
      if (result.status !== "ok" || result.scope !== expected.scope) {
        return { status: "unknown", identity, reason: result.status === "unknown" ? result.reason : "The system Python interpreter changed." };
      }
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && (inspection.fingerprint.executable !== expected.executable
        || inspection.fingerprint.immutableId !== expected.immutableId || inspection.fingerprint.instanceId !== expected.instanceId)) {
        return { status: "unknown", identity, reason: "The installed distribution or interpreter changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const id = uvPipId(fingerprint);
      if (!id) return manual("Unverified Python distribution metadata.");
      if (id.externallyManaged) return manual("This interpreter is externally managed; review its package-manager guidance manually.");
      if (id.scope !== "system") return manual("The distribution is not in the system site-packages that uv --system manages.");
      const detected = detectUvPip(evidence.command).find((item) => !item.manualOnly && item.normalizedName === fingerprint.normalizedName
        && item.requestedVersion === evidence.requestedVersion);
      if (!detected || evidence.manager !== "uv-pip" || evidence.normalizedName !== fingerprint.normalizedName
        || evidence.manualOnly || evidence.uncertainty.length) return manual("Unverified uv pip installation evidence.");
      if (evidence.requestedVersion !== undefined && evidence.requestedVersion !== fingerprint.version) {
        return manual("The requested uv pip version does not verify the installed version.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: uvPipUninstallArgs(fingerprint.normalizedName) };
    },
    describeSource(evidence, selector) {
      const version = typeof selector === "object" ? `==${selector.exact}` : selector === "redacted" ? "<specifier redacted>" : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}uv pip install --system ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "uv-pip") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: uvPipProbeDefinitions() });
      const run = createTrustedCommandRunner(trusted);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateUvPipPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "uv", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const uvPipAdapter = createUvPipAdapter();
