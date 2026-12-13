import { existsSync, realpathSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { FilesystemIdentity, InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { inspectFilesystemRemovalTarget } from "../filesystem-removal.ts";
import { isNpmLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, validateFilesystemPlan } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

/**
 * Playwright keeps one directory per browser revision directly inside its browser cache
 * (`chromium-1255`, `chromium_headless_shell-1255`, `ffmpeg-1013`, ...), plus a `.links` directory with one
 * small file per client project. See test/fixtures/playwright/README.md for the observed layout and assumptions.
 */

/** CLI browser name -> cache directory prefix. Channels such as `chrome` install outside the cache and are not listed. */
const browserDirectories: Readonly<Record<string, string>> = {
  chromium: "chromium",
  "chromium-headless-shell": "chromium_headless_shell",
  "chromium-tip-of-tree": "chromium-tip-of-tree",
  "chromium-tip-of-tree-headless-shell": "chromium_tip_of_tree_headless_shell",
  firefox: "firefox",
  "firefox-beta": "firefox-beta",
  webkit: "webkit",
  ffmpeg: "ffmpeg",
};
/** Evidence name for an install that names no browser; it never identifies a revision. */
const defaultName = "default";
const revisionName = /^([a-z][a-z_-]{0,47})-(\d{1,9})$/;
const knownPrefixes = new Set(Object.values(browserDirectories));
const maxTreeEntries = 100_000;
const maxTreeDepth = 64;

// ---- detection (pure) ----------------------------------------------------------

export function detectPlaywright(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  let i = 0;
  if (basename(argv[0] ?? "") === "npx") {
    i = 1;
    while (argv[i]?.startsWith("-")) {
      if (argv[i] !== "-y" && argv[i] !== "--yes") return [];
      i++;
    }
  }
  if (argv[i] !== "playwright" || argv[i + 1] !== "install") return [];
  let withDeps = false;
  let options = true;
  const names: string[] = [];
  for (const arg of argv.slice(i + 2)) {
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      if (arg === "--with-deps") withDeps = true;
      else if (arg !== "--force") return [];
      continue;
    }
    if (!Object.hasOwn(browserDirectories, arg)) return [];
    if (!names.includes(arg)) names.push(arg);
  }
  const overridden = Object.keys(context.scopeOverrides).some((key) => key === "PLAYWRIGHT_BROWSERS_PATH" || key === "HOME");
  const manualOnly = context.sudo || uncertainty.length > 0 || withDeps || overridden;
  // A no-argument install fetches a version-dependent default set: it proves no particular revision.
  const entries = names.length ? names : [defaultName];
  return entries.map((name) => ({
    manager: "playwright", command, requestedName: name, normalizedName: name, identity: null, uncertainty,
    manualOnly: manualOnly || name === defaultName,
  }));
}

// ---- cache location --------------------------------------------------------------

export type PlaywrightRoot = { readonly root: string; readonly overridden: boolean } | { readonly reason: string };

/** Pi's own environment decides the cache. A project-local or relative setting is never inspected. */
export function defaultPlaywrightRoot(
  env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir(),
): PlaywrightRoot {
  const explicit = env.PLAYWRIGHT_BROWSERS_PATH;
  if (explicit !== undefined && explicit !== "") {
    if (explicit === "0" || !isAbsolute(explicit) || resolve(explicit) !== explicit || explicit.split("/").includes("node_modules")) {
      return { reason: "PLAYWRIGHT_BROWSERS_PATH is project-local or not an absolute path." };
    }
    return { root: explicit, overridden: true };
  }
  if (platform === "darwin") return { root: join(home, "Library", "Caches", "ms-playwright"), overridden: false };
  if (platform === "linux") {
    const xdg = env.XDG_CACHE_HOME;
    return { root: join(xdg && isAbsolute(xdg) && resolve(xdg) === xdg ? xdg : join(home, ".cache"), "ms-playwright"), overridden: false };
  }
  return { reason: "Unsupported platform for Playwright cache inspection." };
}

/** Plain `ls` lists the cache; every attribute is then read by the adapter itself with lstat. */
export function playwrightProbeDefinitions(roots: readonly string[]): ProbeDefinition[] {
  const approved = new Set(roots.filter(isNpmLocalPath));
  return [{
    id: "playwright.ls", program: "ls", offline: true,
    args: (parameters) => parameters.length === 1 && approved.has(parameters[0]) ? ["-1A", "--", parameters[0]] : undefined,
    validateOutput: (stdout) => stdout.split("\n").every((line) => line === "" || /^[\x20-\x7e]{1,255}$/.test(line)),
  }];
}

export async function systemListRuntime(): Promise<TrustedCommandOptions | undefined> {
  const dirs = ["/bin", "/usr/bin"].filter((dir) => existsSync(dir));
  if (!dirs.length) return undefined;
  try { return { trustedRoots: dirs.map((dir) => realpathSync(dir)), binDirectories: dirs }; } catch { return undefined; }
}

// ---- inspection ----------------------------------------------------------------------

type State = "unshared" | "shared" | "linked" | "mixed" | "incomplete" | "unverified";

const reasons: Record<Exclude<State, "unshared">, string> = {
  shared: "More than one Playwright client project uses this cache, so a revision may be shared; remove it with the Playwright tooling instead.",
  linked: "The revision or the cache contains links; review it manually.",
  mixed: "The cache contains entries Playwright does not explain; review it manually.",
  incomplete: "The revision is not marked as completely installed; review it manually.",
  unverified: "The revision could not be verified as a private directory in a dedicated cache root.",
};

const sameDirectoryEntries = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().every((name, index) => name === [...b].sort()[index]);

/** Walk a revision tree with lstat only. Any link, special file, hard link, device change or size overrun is not provable. */
async function cleanTree(path: string, device: bigint, depth: number, budget: { count: number }): Promise<boolean> {
  if (depth > maxTreeDepth || ++budget.count > maxTreeEntries) return false;
  const stats = await lstat(path, { bigint: true });
  if (stats.dev !== device) return false;
  if (stats.isFile()) return stats.nlink === 1n;
  if (!stats.isDirectory()) return false;
  for (const entry of await readdir(path)) if (!await cleanTree(join(path, entry), device, depth + 1, budget)) return false;
  return true;
}

/** Client projects register themselves as regular files in `.links`; more than one means a revision may be shared. */
async function clientState(root: string): Promise<"none" | "single" | "shared" | "linked"> {
  const path = join(root, ".links");
  let stats;
  try { stats = await lstat(path); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "none" : "shared";
  }
  if (stats.isSymbolicLink()) return "linked";
  if (!stats.isDirectory()) return "shared";
  try {
    const entries = await readdir(path);
    for (const entry of entries) {
      const file = await lstat(join(path, entry));
      if (!file.isFile() || file.size > 4096) return "shared";
    }
    return entries.length === 0 ? "none" : entries.length === 1 ? "single" : "shared";
  } catch { return "shared"; }
}

function unknownIdentity(root: string, normalizedName: string) {
  return { manager: "playwright", scope: root, normalizedName };
}

async function inspectRoot(root: string, overridden: boolean, names: readonly string[], probe: Parameters<ManagerAdapter["inspectCurrent"]>[1],
  signal?: AbortSignal): Promise<CurrentInventory> {
  if (!isNpmLocalPath(root)) return { status: "unknown", reason: "Unsupported Playwright cache path." };
  try {
    if (await realpath(root) !== root || (await lstat(root)).isSymbolicLink()) {
      return { status: "unknown", reason: "The Playwright cache path is or contains a link." };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { status: "unknown", reason: "The Playwright cache could not be read." };
    return {
      status: "ok", scope: root,
      inspections: names.map((normalizedName) => overridden || normalizedName === defaultName
        ? { status: "unknown" as const, identity: unknownIdentity(root, normalizedName), reason: "No Playwright cache was found at the configured location." }
        : { status: "absent" as const, identity: unknownIdentity(root, normalizedName) }),
    };
  }
  const reply = await probe.run({ id: "playwright.ls", parameters: [root] }, signal);
  if (reply.status !== "ok") return { status: "unknown", reason: `ls: ${reply.reason}` };
  const listed = reply.stdout.split("\n").filter(Boolean);
  let actual: string[];
  try { actual = await readdir(root); } catch { return { status: "unknown", reason: "The Playwright cache could not be read." }; }
  if (!sameDirectoryEntries(listed, actual) || new Set(listed).size !== listed.length) {
    return { status: "unknown", reason: "The Playwright cache changed while it was being read." };
  }
  const revisions = new Map<string, string[]>();
  let mixed = false;
  for (const entry of listed) {
    const match = revisionName.exec(entry);
    if (entry === ".links") continue;
    if (match && knownPrefixes.has(match[1])) revisions.set(match[1], [...revisions.get(match[1]) ?? [], entry]);
    else mixed = true;
  }
  const clients = await clientState(root);
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = unknownIdentity(root, normalizedName);
    if (normalizedName === defaultName || !Object.hasOwn(browserDirectories, normalizedName)) {
      inspections.push({ status: "unknown", identity, reason: "A no-argument install does not identify which revisions it owns." });
      continue;
    }
    const found = revisions.get(browserDirectories[normalizedName]) ?? [];
    if (!found.length) {
      inspections.push(overridden
        ? { status: "unknown", identity, reason: "The cache location may differ from where the command ran." }
        : { status: "absent", identity });
      continue;
    }
    if (found.length > 1) {
      inspections.push({ status: "unknown", identity, reason: `Several ${normalizedName} revisions exist; which one this command installed is unknown.` });
      continue;
    }
    const directory = found[0];
    const revision = revisionName.exec(directory)![2];
    let stats;
    try { stats = await lstat(join(root, directory), { bigint: true }); } catch {
      inspections.push({ status: "unknown", identity, reason: "The Playwright revision could not be read." });
      continue;
    }
    let state: State = "unshared";
    let filesystem: { rootIdentity: FilesystemIdentity; target: { relativePath: string; kind: "directory"; identity: FilesystemIdentity } } | undefined;
    if (stats.isSymbolicLink() || !stats.isDirectory()) state = "linked";
    else if (mixed) state = "mixed";
    else if (clients === "linked") state = "linked";
    else if (clients === "shared") state = "shared";
    else {
      try {
        const marker = await lstat(join(root, directory, "INSTALLATION_COMPLETE"));
        if (!marker.isFile()) state = "incomplete";
        else if (!await cleanTree(join(root, directory), stats.dev, 0, { count: 0 })) state = "linked";
      } catch { state = "incomplete"; }
    }
    if (state === "unshared") {
      const inspected = await inspectFilesystemRemovalTarget(root, directory, "directory");
      if (!inspected || inspected.target.identity.inode !== stats.ino.toString()) state = "unverified";
      else filesystem = { rootIdentity: inspected.rootIdentity, target: { ...inspected.target, kind: "directory" } };
    }
    const fingerprint: InstallFingerprint = {
      ...identity, version: revision, executable: reply.executable, location: join(root, directory),
      ...(reply.executableStamp ? { executableStamp: reply.executableStamp } : {}),
      immutableId: directory, instanceId: `${state}:${stats.dev}:${stats.ino}:${stats.ctimeNs}`,
      ...(filesystem && state === "unshared" ? { filesystem: { root, rootIdentity: filesystem.rootIdentity, targets: [filesystem.target] } } : {}),
    };
    inspections.push({ status: "installed", fingerprint, installedAt: Number(stats.mtimeMs) });
  }
  return { status: "ok", scope: root, inspections };
}

function stateOf(fingerprint: InstallFingerprint): State | undefined {
  const state = fingerprint.instanceId?.split(":")[0];
  return state === "unshared" || state === "shared" || state === "linked" || state === "mixed" || state === "incomplete" || state === "unverified"
    ? state : undefined;
}

// ---- adapter -----------------------------------------------------------------------------

export function createPlaywrightAdapter({ root = () => defaultPlaywrightRoot(), runtime = systemListRuntime }: {
  readonly root?: () => PlaywrightRoot;
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "playwright",
    detectorVersion: 1,
    detect: detectPlaywright,
    isCacheableName: (name) => name === defaultName || Object.hasOwn(browserDirectories, name),
    runtime,
    probeDefinitions() {
      const scope = root();
      return playwrightProbeDefinitions("root" in scope ? [scope.root] : []);
    },
    async inspectCurrent(names, probe, signal) {
      const scope = root();
      return "root" in scope ? inspectRoot(scope.root, scope.overridden, names, probe, signal) : { status: "unknown", reason: scope.reason };
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      const scope = root();
      if (expected.manager !== "playwright" || !("root" in scope) || scope.root !== expected.scope) {
        return { status: "unknown", identity, reason: "The Playwright cache location changed." };
      }
      const result = await inspectRoot(scope.root, scope.overridden, [expected.normalizedName], probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      return result.inspections[0];
    },
    plan(evidence, { fingerprint }): RemovalPlan {
      const manual = (reason: string): RemovalPlan => ({ kind: "manual", reason });
      if (evidence.manager !== "playwright" || evidence.normalizedName !== fingerprint.normalizedName || evidence.manualOnly
        || evidence.uncertainty.length || !detectPlaywright(evidence.command).some((item) => !item.manualOnly && item.normalizedName === evidence.normalizedName)) {
        return manual("Unverified Playwright installation evidence.");
      }
      const state = stateOf(fingerprint);
      if (state !== "unshared") return manual(state ? reasons[state] : "Unverified Playwright revision.");
      if (!fingerprint.filesystem) return manual(reasons.unverified);
      return { kind: "file", ...fingerprint.filesystem };
    },
    describeSource(evidence) {
      const name = evidence.normalizedName === defaultName ? "" : ` ${displayText(evidence.normalizedName)}`;
      return `${evidence.command.context.sudo ? "sudo " : ""}playwright install${name}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "playwright") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: playwrightProbeDefinitions([fingerprint.scope]) });
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateFilesystemPlan,
        async invoke() { return { status: "unknown", reason: "unsafe" }; }, // filesystem plans never use a subprocess
      });
    },
  };
  return adapter;
}

export const playwrightAdapter = createPlaywrightAdapter();
