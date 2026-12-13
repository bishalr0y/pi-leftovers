import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { InstallEvidence, Inspection, ParsedCommand, ReadOnlyProbe } from "../contracts.ts";
import { displayText } from "../display.ts";
import type { ProbeDefinition, TrustedCommandOptions } from "../probes.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

const packagePart = /^[a-z0-9][a-z0-9+.-]{0,127}$/;
const architecture = /^[a-z0-9][a-z0-9-]{0,31}$/;
const version = /^[A-Za-z0-9][A-Za-z0-9.+:~\-]{0,127}$/;
const scope = "/var/lib/dpkg";
const format = "${binary:Package}\t${db:Status-Abbrev}\t${Version}\t${Architecture}\\n";

interface AptSpec {
  readonly packageName: string;
  readonly architecture?: string;
  readonly requestedVersion?: string;
  readonly normalizedName: string;
}

interface DpkgRow {
  readonly packageName: string;
  readonly architecture: string;
  readonly version: string;
  readonly status: string;
}

export function parseAptSpec(raw: string): AptSpec | undefined {
  const equals = raw.indexOf("=");
  const token = equals === -1 ? raw : raw.slice(0, equals);
  const requestedVersion = equals === -1 ? undefined : raw.slice(equals + 1);
  if (requestedVersion !== undefined && !version.test(requestedVersion)) return undefined;
  const colon = token.lastIndexOf(":");
  const packageName = colon === -1 ? token : token.slice(0, colon);
  const arch = colon === -1 ? undefined : token.slice(colon + 1);
  if (!packagePart.test(packageName) || (arch !== undefined && !architecture.test(arch))) return undefined;
  return { packageName, ...(arch ? { architecture: arch } : {}), ...(requestedVersion ? { requestedVersion } : {}),
    normalizedName: arch ? `${packageName}:${arch}` : packageName };
}

const booleanFlags = new Set([
  "-y", "--yes", "--assume-yes", "-q", "--quiet", "--no-install-recommends", "--install-recommends",
  "--reinstall", "--download-only", "--fix-broken", "-f", "--allow-downgrades", "--allow-change-held-packages",
]);
const valueFlags = new Set(["-o", "--option", "-t", "--target-release", "--default-release"]);
const unsafeFlags = new Set(["--allow-unauthenticated", "--force-yes"]);

export function detectApt(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, call, uncertainty } = command;
  const program = basename(argv[0] ?? "");
  if ((program !== "apt" && program !== "apt-get") || argv[1] !== "install" || call.result.isError
    || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  let options = true;
  const specs: AptSpec[] = [];
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      if (unsafeFlags.has(flag) && inline === undefined) continue;
      if (booleanFlags.has(flag) && inline === undefined) continue;
      if (!valueFlags.has(flag)) return [];
      const value = inline ?? argv[++i];
      if (!value) return [];
      continue;
    }
    const spec = parseAptSpec(arg);
    if (!spec) return [];
    specs.push(spec);
  }
  return specs.map((spec) => ({
    manager: "apt", command, requestedName: spec.packageName, normalizedName: spec.normalizedName,
    ...(spec.requestedVersion ? { requestedVersion: spec.requestedVersion } : {}), identity: null,
    uncertainty, manualOnly: true,
  }));
}

/** Parse a complete dpkg-query listing. Malformed or duplicate rows fail closed. */
export function parseDpkgListing(stdout: string): Map<string, DpkgRow> | undefined {
  const rows = new Map<string, DpkgRow>();
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const fields = line.split("\t");
    if (fields.length !== 4) return undefined;
    const [binaryName, status, installedVersion, arch] = fields;
    const spec = parseAptSpec(binaryName);
    if (!spec || spec.requestedVersion || !/^[a-z][a-z ]{2}$/.test(status) || !version.test(installedVersion) || !architecture.test(arch)) return undefined;
    const normalizedName = `${spec.packageName}:${arch}`;
    if (rows.has(normalizedName)) return undefined;
    rows.set(normalizedName, { packageName: spec.packageName, architecture: arch, version: installedVersion, status });
  }
  return rows;
}

export function aptProbeDefinitions(): readonly ProbeDefinition[] {
  return [{
    id: "apt.list", program: "dpkg-query", offline: true,
    args: (parameters) => parameters.length === 0 ? ["-W", `-f=${format}`] : undefined,
    validateOutput: (stdout) => parseDpkgListing(stdout) !== undefined,
  }];
}

async function listTimestamp(dbRoot: string, row: DpkgRow): Promise<number | null> {
  const candidates = [join(dbRoot, "info", `${row.packageName}:${row.architecture}.list`), join(dbRoot, "info", `${row.packageName}.list`)];
  for (const path of candidates) {
    try {
      const info = await lstat(path);
      if (info.isFile() && !info.isSymbolicLink()) return info.mtimeMs;
    } catch { /* Try the unqualified list file, then report no timestamp. */ }
  }
  return null;
}

async function inspect(dbRoot: string, names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const reply = await probe.run({ id: "apt.list", parameters: [] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `dpkg-query: ${reply.reason}` };
  const rows = parseDpkgListing(reply.stdout);
  if (!rows) return { status: "unknown", reason: "Unreadable dpkg package listing." };
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const requested = parseAptSpec(normalizedName);
    const identity = { manager: "apt", scope: dbRoot, normalizedName };
    if (!requested) { inspections.push({ status: "unknown", identity, reason: "Invalid apt package identity." }); continue; }
    const matches = requested.architecture
      ? [rows.get(`${requested.packageName}:${requested.architecture}`)].filter((row): row is DpkgRow => Boolean(row))
      : [...rows.values()].filter((row) => row.packageName === requested.packageName);
    if (matches.length > 1) { inspections.push({ status: "unknown", identity, reason: "Package is installed for multiple architectures." }); continue; }
    const row = matches[0];
    if (!row || row.status !== "ii ") { inspections.push({ status: "absent", identity }); continue; }
    const installedAt = await listTimestamp(dbRoot, row);
    inspections.push({ status: "installed", installedAt, fingerprint: {
      manager: "apt", scope: dbRoot, normalizedName, version: row.version,
      executable: reply.executable, ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      location: join(dbRoot, "info"), immutableId: `${row.packageName}:${row.architecture}=${row.version}`,
      instanceId: `${row.status}:${row.packageName}:${row.architecture}:${row.version}:${installedAt ?? "unknown"}`,
    } });
  }
  return { status: "ok", scope: dbRoot, inspections };
}

export function localDpkgRuntime(): TrustedCommandOptions | undefined {
  try {
    const executable = realpathSync("/usr/bin/dpkg-query");
    if (executable !== "/usr/bin/dpkg-query") return undefined;
    return { trustedRoots: ["/usr"], binDirectories: ["/usr/bin"] };
  } catch { return undefined; }
}

export function createAptAdapter({ dbRoot = scope, runtime = async () => localDpkgRuntime() }: {
  readonly dbRoot?: string;
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  return {
    id: "apt", detectorVersion: 1, detect: detectApt,
    isCacheableName: (name) => {
      const parsed = parseAptSpec(name);
      return parsed !== undefined && parsed.requestedVersion === undefined;
    },
    runtime, probeDefinitions: aptProbeDefinitions,
    inspectCurrent: (names, probe, signal) => inspect(dbRoot, names, probe, signal),
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "apt" || expected.scope !== dbRoot) return { status: "unknown", identity, reason: "Invalid dpkg fingerprint." };
      const result = await inspect(dbRoot, [expected.normalizedName], probe, signal);
      return result.status === "ok" ? result.inspections[0] : { status: "unknown", identity, reason: result.reason };
    },
    plan(evidence, inspection) {
      const spec = parseAptSpec(evidence.normalizedName);
      if (!spec || inspection.fingerprint.manager !== "apt") return { kind: "manual", reason: "Unverified apt package identity." };
      const installed = inspection.fingerprint.immutableId?.match(/^([a-z0-9][a-z0-9+.-]*):([a-z0-9][a-z0-9-]*)=/);
      if (!installed || installed[1] !== spec.packageName || (spec.architecture && installed[2] !== spec.architecture)) {
        return { kind: "manual", reason: "Unverified apt package architecture." };
      }
      const token = spec.architecture ? `${spec.packageName}:${spec.architecture}` : spec.packageName;
      return { kind: "manual", reason: "APT removal requires an explicit sudo command after dependency review.",
        displayCommand: `sudo apt remove -- ${token}` };
    },
    describeSource(evidence, selector) {
      const selected = typeof selector === "object" ? `=${selector.exact}` : selector === "redacted" ? "=<version redacted>" : "";
      return `${evidence.command.context.sudo ? "sudo " : ""}apt install ${displayText(evidence.normalizedName)}${selected}`;
    },
  };
}

export const aptAdapter = createAptAdapter();
