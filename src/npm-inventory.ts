import { constants, type Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  sameIdentity, type InstallFingerprint, type InstallIdentity, type Inspection, type Manager, type ReadOnlyProbe,
} from "./contracts.ts";
import { isNpmLocalPath, npmOfflineFlags } from "./npm-probes.ts";
import { isNpmPackageName } from "./npm-spec.ts";
import { detectNpm } from "./npm.ts";

type ObjectRow = Record<string, unknown>;
type Scope = { prefix: string; root: string; executable: string; executableStamp?: string; parameters: readonly string[]; exists: boolean };
type Unknown = { status: "unknown"; reason: string };
type CurrentInventory = Unknown | { status: "ok"; scope: string; inspections: readonly Inspection[] };
type Directory = { status: "directory"; stats: Stats } | { status: "missing" | "unsafe" };

export interface NpmManager extends Manager {
  /** The scope is the current default prefix, not the historical install location. */
  inspectCurrent(names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory>;
}

const installedVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const unknown = (reason: string): Unknown => ({ status: "unknown", reason });
const unverified = (identity: InstallIdentity, reason: string): Inspection => ({ ...unknown(reason), identity });
const absent = (identity: InstallIdentity): Inspection => ({ status: "absent", identity });

function object(value: unknown): ObjectRow | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ObjectRow : undefined;
}

async function directoryAt(path: string): Promise<Directory> {
  try {
    const stats = await lstat(path);
    if (!stats.isDirectory() || stats.isSymbolicLink() || await realpath(path) !== path) return { status: "unsafe" };
    return { status: "directory", stats };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe" };
  }
}

async function packageDirectory(scope: Scope, name: string): Promise<Directory> {
  if (!scope.exists) return { status: "missing" };
  const parent = name.includes("/") ? await directoryAt(join(scope.root, name.split("/")[0])) : undefined;
  if (parent && parent.status !== "directory") return parent;
  return directoryAt(join(scope.root, name));
}

async function readManifest(location: string): Promise<{ manifest: ObjectRow; stamp: string } | undefined> {
  const path = join(location, "package.json");
  const cap = 256 * 1024;
  try {
    const before = await lstat(path);
    if (!before.isFile() || await realpath(path) !== path) return undefined;
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = await fd.stat();
      if (!stats.isFile() || stats.dev !== before.dev || stats.ino !== before.ino
        || stats.size > cap || await realpath(path) !== path) return undefined;
      const bytes = Buffer.alloc(Math.min(stats.size + 1, cap + 1));
      let read = 0;
      while (read < bytes.length) {
        const part = await fd.read(bytes, read, bytes.length - read, null);
        if (!part.bytesRead) break;
        read += part.bytesRead;
      }
      if (read !== stats.size) return undefined;
      const final = await fd.stat();
      if (final.ctimeMs !== stats.ctimeMs || final.mtimeMs !== stats.mtimeMs) return undefined;
      const manifest = object(JSON.parse(bytes.toString("utf8", 0, read)));
      return manifest && { manifest, stamp: fileStamp(stats) };
    } finally {
      await fd.close();
    }
  } catch {
    return undefined;
  }
}

function fileStamp({ dev, ino, ctimeMs, birthtimeMs, mtimeMs, size }: Stats): string {
  return `${dev}:${ino}:${ctimeMs}:${birthtimeMs}:${mtimeMs}:${size}`;
}

async function readScope(probe: ReadOnlyProbe, prefix?: string, executable?: string, signal?: AbortSignal): Promise<Scope | Unknown> {
  signal?.throwIfAborted();
  if (prefix !== undefined && !isNpmLocalPath(prefix)) return unknown("Invalid npm prefix");
  const parameters = prefix === undefined ? [] : [prefix];
  const reply = await probe.run({ id: "npm.root", parameters }, signal);
  if (reply.status === "unknown") return unknown(`npm root: ${reply.reason}`);
  const root = reply.stdout.trim();
  const detectedPrefix = dirname(dirname(root));
  if (!isNpmLocalPath(root) || !isNpmLocalPath(detectedPrefix) || root !== join(detectedPrefix, "lib", "node_modules")
    || (prefix !== undefined && prefix !== detectedPrefix) || !isNpmLocalPath(reply.executable)
    || (executable !== undefined && executable !== reply.executable)) return unknown("Unexpected npm executable or root");
  const base = await directoryAt(detectedPrefix);
  if (base.status !== "directory") return unknown("npm prefix is not a verified local directory");
  const lib = await directoryAt(join(detectedPrefix, "lib"));
  const modules = lib.status === "directory" ? await directoryAt(root) : lib;
  if (modules.status === "unsafe") return unknown("npm root is not a verified local directory");
  return { prefix: detectedPrefix, root, executable: reply.executable, executableStamp: reply.executableStamp, parameters, exists: modules.status === "directory" };
}

function reportsProblems(row: ObjectRow): boolean {
  return Boolean(row.error || row.missing || row.invalid || row.extraneous)
    || (row.problems !== undefined && (!Array.isArray(row.problems) || row.problems.length > 0));
}

async function readList(probe: ReadOnlyProbe, scope: Scope, name?: string, signal?: AbortSignal): Promise<Map<string, ObjectRow> | Unknown> {
  signal?.throwIfAborted();
  const request = name === undefined ? { id: "npm.list", parameters: scope.parameters }
    : { id: "npm.package", parameters: [name, ...scope.parameters] };
  let reply = await probe.run(request, signal);
  // npm's targeted query can exit nonzero when there is no match. Confirm
  // absence with a complete list rather than interpreting that exit as absent.
  if (name !== undefined && reply.status === "unknown" && reply.reason === "failed"
    && (await packageDirectory(scope, name)).status === "missing") {
    reply = await probe.run({ id: "npm.list", parameters: scope.parameters }, signal);
  }
  if (reply.status === "unknown") return unknown(`npm list: ${reply.reason}`);
  if (reply.executable !== scope.executable || reply.executableStamp !== scope.executableStamp) return unknown("npm executable changed between probes");
  try {
    const tree = object(JSON.parse(reply.stdout));
    if (!tree || tree.name !== "lib" || reportsProblems(tree)) return unknown("Incomplete npm inventory");
    if (tree.dependencies === undefined) return new Map();
    const deps = object(tree.dependencies);
    if (!deps) return unknown("Incomplete npm inventory");
    const items = new Map<string, ObjectRow>();
    for (const [key, value] of Object.entries(deps)) {
      const item = object(value);
      if (!item || reportsProblems(item) || typeof item.version !== "string") return unknown("Incomplete npm inventory");
      items.set(key, item);
    }
    return items;
  } catch {
    return unknown("Malformed npm inventory");
  }
}

async function inspectItem(identity: InstallIdentity, scope: Scope, items: Map<string, ObjectRow>): Promise<Inspection> {
  const { normalizedName: name } = identity;
  const item = items.get(name);
  const directory = await packageDirectory(scope, name);
  if (directory.status === "unsafe") return unverified(identity, "Linked or unreadable package directory");
  if (directory.status === "missing" && !item) return absent(identity);
  if (directory.status !== "directory" || !item) return unverified(identity, "npm inventory and package directory disagree");
  const location = join(scope.root, name);
  if (item.link || item.overridden || (typeof item.resolved === "string" && /^file:/i.test(item.resolved))
    || (item.path !== undefined && item.path !== location) || (item.name !== undefined && item.name !== name)) {
    return unverified(identity, "Linked, overridden, or mismatched npm inventory entry");
  }
  const observed = await readManifest(location);
  const version = typeof item.version === "string" && installedVersion.test(item.version) ? item.version : undefined;
  if (!version || observed?.manifest.name !== name || observed.manifest.version !== version) {
    return unverified(identity, "npm inventory and package manifest disagree");
  }
  const { mtimeMs } = directory.stats;
  return {
    status: "installed", fingerprint: { ...identity, executable: scope.executable, location, version,
      ...(scope.executableStamp === undefined ? {} : { executableStamp: scope.executableStamp }),
      instanceId: `${fileStamp(directory.stats)}|${observed.stamp}` },
    installedAt: Number.isFinite(mtimeMs) && mtimeMs > 0 ? mtimeMs : null,
  };
}

function isNpmIdentity(identity: InstallIdentity): boolean {
  return identity.manager === "npm" && isNpmLocalPath(identity.scope) && isNpmPackageName(identity.normalizedName);
}

async function inspectScope(scope: Scope, identities: readonly InstallIdentity[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<Inspection[]> {
  if (!identities.length) return [];
  const items = await readList(probe, scope, undefined, signal);
  if (!(items instanceof Map)) return identities.map((identity) => unverified(identity, items.reason));
  const inspections: Inspection[] = [];
  for (const identity of identities) {
    signal?.throwIfAborted();
    inspections.push(isNpmIdentity(identity)
      ? await inspectItem(identity, scope, items) : unverified(identity, "Invalid npm identity"));
  }
  return inspections;
}

export function createNpmManager(): NpmManager {
  return {
    id: "npm",
    detect: detectNpm,
    async inspectCurrent(names, probe, signal) {
      const scope = await readScope(probe, undefined, undefined, signal);
      if ("status" in scope) return scope;
      const identities = names.map((normalizedName) => ({ manager: "npm", scope: scope.prefix, normalizedName }));
      return { status: "ok", scope: scope.prefix, inspections: await inspectScope(scope, identities, probe, signal) };
    },
    async inspect(identities, probe) {
      const byScope = new Map<string, number[]>();
      const results: Inspection[] = [];
      identities.forEach((identity, index) => {
        if (!isNpmIdentity(identity)) {
          results[index] = unverified(identity, "Invalid npm identity");
          return;
        }
        const group = byScope.get(identity.scope) ?? [];
        group.push(index);
        byScope.set(identity.scope, group);
      });
      for (const [prefix, indexes] of byScope) {
        const scope = await readScope(probe, prefix);
        const group = indexes.map((index) => identities[index]);
        const inspections = "status" in scope ? group.map((identity) => unverified(identity, scope.reason))
          : await inspectScope(scope, group, probe);
        indexes.forEach((index, offset) => { results[index] = inspections[offset]; });
      }
      return results;
    },
    async revalidate(expected, probe, signal) {
      const { manager, scope: prefix, normalizedName } = expected;
      const identity = { manager, scope: prefix, normalizedName };
      if (!isNpmIdentity(identity) || !isNpmLocalPath(expected.executable)) return unverified(identity, "Invalid npm fingerprint");
      const scope = await readScope(probe, prefix, expected.executable, signal);
      if ("status" in scope) return unverified(identity, scope.reason);
      const items = await readList(probe, scope, normalizedName, signal);
      return items instanceof Map ? inspectItem(identity, scope, items) : unverified(identity, items.reason);
    },
    plan(evidence, { fingerprint }) {
      const { scope, location, executable, normalizedName, version } = fingerprint;
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      if (!isNpmIdentity(fingerprint) || !evidence.identity || !sameIdentity(evidence.identity, fingerprint)
        || evidence.manager !== "npm" || evidence.normalizedName !== normalizedName || evidence.manualOnly
        || evidence.uncertainty.length || location !== join(scope, "lib", "node_modules", normalizedName) || !isNpmLocalPath(executable)
        || !detectNpm(evidence.command).some((item) => !item.manualOnly && item.normalizedName === normalizedName
          && item.requestedVersion === evidence.requestedVersion)) return manual("Unverified npm installation evidence");
      if (!version || !installedVersion.test(version)
        || (evidence.requestedVersion !== undefined && evidence.requestedVersion.replace(/^v/, "") !== version)) {
        return manual("Requested npm selector does not verify the installed version");
      }
      return { kind: "argv", executable, args: [...npmOfflineFlags, `--prefix=${scope}`, "uninstall", "--", normalizedName] };
    },
  };
}
