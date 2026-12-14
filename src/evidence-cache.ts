import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Manager, ShellCall, Uncertainty } from "./contracts.ts";
import { discoverSessions, readSession, type SessionDiagnostic, type SessionFile } from "./sessions.ts";
import { parseShellCall, shellParserVersion } from "./split.ts";

const schemaVersion = 2;
const maxCacheBytes = 1024 * 1024;
const concurrency = 4;
const uncertaintyValues = new Set<unknown>(["scope", "identity", "execution", "expansion"]);
const exactVersion = /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/;

// Birth time tells a new file apart from one that reuses a freed inode number (common on Linux).
type Stamp = Pick<Stats, "size" | "mtimeMs" | "ctimeMs" | "birthtimeMs" | "dev" | "ino">;
const stampKeys = ["size", "mtimeMs", "ctimeMs", "birthtimeMs", "dev", "ino"] as const;
/** Unbounded tags and ranges must not enter the cache. */
export type CachedSelector = "none" | "redacted" | "latest" | { readonly exact: string };

export function projectEvidenceSelector(requested: string | undefined, manager?: string): CachedSelector {
  if (manager === "go" && requested === "latest") return "latest";
  if (requested === undefined) return "none";
  const version = exactVersion.test(requested) && manager === "go" ? requested : exactVersion.exec(requested)?.[1];
  return version === undefined ? "redacted" : { exact: version };
}

type Datum = {
  readonly manager: string;
  readonly normalizedName: string;
  readonly selector: CachedSelector;
  readonly timestamp: number;
  readonly callIndex: number;
  readonly manualOnly: boolean;
  readonly sudo: boolean;
  readonly uncertainty: readonly Uncertainty[];
};

export interface EvidenceReference {
  readonly file: SessionFile;
  readonly stamp: Stamp;
  /** Position in the reader's result, valid only for this file snapshot. */
  readonly callIndex: number;
}

export interface CachedEvidence extends Omit<Datum, "callIndex"> {
  readonly reference: EvidenceReference;
  /** Pi's encoded project directory name, derived at scan time, not written to cache. */
  readonly project: string | undefined;
}

export interface EvidenceDetector extends Pick<Manager, "id" | "detect"> {
  /** Increment when detector behavior or name validation changes. */
  readonly version: number;
  /** Allow only normalized package names, never a path, URL, or arbitrary argument. */
  readonly isCacheableName: (name: string) => boolean;
}

export interface EvidenceScanOptions {
  readonly agentDir?: string;
  readonly sessionsRoot?: string;
  /** Usually derived from the manager registry; see src/managers/index.ts. */
  readonly detectors: readonly EvidenceDetector[];
  readonly onDiagnostic?: (diagnostic: SessionDiagnostic) => void;
  readonly signal?: AbortSignal;
  /** Existing cache files can still be read; never create directories or entries. */
  readonly readOnly?: boolean;
  /** Overrides file reads for instrumentation; production uses the read-only reader. */
  readonly read?: typeof readSession;
}

export interface EvidenceScan {
  readonly evidence: readonly CachedEvidence[];
  readonly sessions: number;
  readonly cacheHits: number;
  readonly sessionReads: number;
  /** Unreadable, changing, or incomplete files, whose results are not cached. */
  readonly unstableSessions: number;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function equalStamp(a: unknown, b: Stamp): boolean {
  const row = record(a);
  return Boolean(row && stampKeys.every((name) => row[name] === b[name]));
}

function sameInode(a: Stamp, b: Stamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

async function getStamp(file: SessionFile): Promise<Stamp | undefined> {
  const rel = relative(file.root, file.path);
  if (!isAbsolute(file.root) || !isAbsolute(file.path) || !rel || rel === ".." || rel.startsWith(`..${sep}`)
    || isAbsolute(rel) || !file.path.endsWith(".jsonl")) return undefined;
  try {
    const stats = await lstat(file.path);
    if (!stats.isFile() || await realpath(file.path) !== file.path) return undefined;
    const { size, mtimeMs, ctimeMs, birthtimeMs, dev, ino } = stats;
    return { size, mtimeMs, ctimeMs, birthtimeMs, dev, ino };
  } catch {
    return undefined;
  }
}

function isPrivate(stats: Stats): boolean {
  return (stats.mode & 0o077) === 0 && (process.getuid === undefined || stats.uid === process.getuid());
}

async function prepareCache(agentDir: string, readOnly: boolean): Promise<string | undefined> {
  try {
    let path = await realpath(agentDir);
    for (const name of ["leftovers", "cache"]) {
      path = join(path, name);
      if (!readOnly) {
        try { await mkdir(path, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const stats = await lstat(path);
      if (!stats.isDirectory() || !isPrivate(stats) || await realpath(path) !== path) return undefined;
    }
    return path;
  } catch {
    return undefined; // cache is an optimization; a read-only scan still works
  }
}

function cacheableName(value: unknown, detector: EvidenceDetector): value is string {
  // Namespace/package names are deliberately retained as evidence. Reject
  // common credential forms and long opaque runs even if valid name syntax.
  return typeof value === "string" && value.length <= 214 && /^@?[A-Za-z0-9._:-]+(?:\/[A-Za-z0-9._:-]+)*$/.test(value)
    && detector.isCacheableName(value)
    && !/(?:^|[@/._-])(?:github_pat_|gh[pousr]_|npm_|glpat[-_]|xox[baprs]-|sk[-_]|akia[0-9a-z])/i.test(value)
    && !/[A-Za-z0-9]{24}/.test(value);
}

function validateDatum(value: unknown, detectors: Map<string, EvidenceDetector>): Datum | undefined {
  const item = record(value);
  if (!item || typeof item.manager !== "string") return undefined;
  const detector = detectors.get(item.manager);
  if (!detector || !cacheableName(item.normalizedName, detector) || !Number.isSafeInteger(item.timestamp)
    || (item.timestamp as number) < 0 || !Number.isSafeInteger(item.callIndex) || (item.callIndex as number) < 0
    || typeof item.manualOnly !== "boolean" || typeof item.sudo !== "boolean" || !Array.isArray(item.uncertainty)
    || item.uncertainty.length > uncertaintyValues.size || !item.uncertainty.every((value) => uncertaintyValues.has(value))) return undefined;
  const { manager, normalizedName, timestamp, callIndex, manualOnly, sudo, uncertainty, selector } = item;
  const base = { manager, normalizedName, timestamp: timestamp as number, callIndex: callIndex as number,
    manualOnly, sudo, uncertainty: uncertainty as Uncertainty[] };
  if (manager === "go" && selector === "latest") return { ...base, selector };
  if (selector === "none" || selector === "redacted") return { ...base, selector, manualOnly: manualOnly || selector === "redacted" };
  const exact = record(selector)?.exact;
  if (typeof exact !== "string" || (manager === "go" ? !exactVersion.test(exact) : exactVersion.exec(exact)?.[1] !== exact)) return undefined;
  return { ...base, selector: { exact } };
}

async function load(path: string, stamp: Stamp, registry: string, detectors: Map<string, EvidenceDetector>): Promise<Datum[] | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || !isPrivate(stat) || stat.size > maxCacheBytes) return undefined;
      const data = record(JSON.parse(await file.readFile("utf8")));
      if (data?.schema !== schemaVersion || data.registry !== registry || !equalStamp(data.stamp, stamp) || !Array.isArray(data.evidence)) return undefined;
      const entries = data.evidence.map((value) => validateDatum(value, detectors));
      return entries.every((value) => value !== undefined) ? entries : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

async function save(path: string, stamp: Stamp, registry: string, evidence: Datum[]): Promise<void> {
  const text = JSON.stringify({ schema: schemaVersion, registry, stamp, evidence });
  if (Buffer.byteLength(text) > maxCacheBytes) return;
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, "wx", 0o600);
    try { await file.writeFile(text); } finally { await file.close(); }
    await rename(temp, path);
  } catch {
    await unlink(temp).catch(() => {});
  }
}

function extract(calls: readonly ShellCall[], detectors: Map<string, EvidenceDetector>): Datum[] {
  const data: Datum[] = [];
  calls.forEach((call, callIndex) => {
    if (!Number.isSafeInteger(call.timestamp) || call.timestamp < 0) return;
    for (const command of parseShellCall(call)) {
      for (const detector of detectors.values()) {
        for (const item of detector.detect(command)) {
          if (item.manager !== detector.id || !cacheableName(item.normalizedName, detector)) continue;
          const selector = projectEvidenceSelector(item.requestedVersion, detector.id);
          const uncertainty = [...new Set([...item.uncertainty, ...command.uncertainty])].sort();
          data.push({ manager: detector.id, normalizedName: item.normalizedName, selector, timestamp: call.timestamp, callIndex,
            sudo: command.context.sudo, uncertainty,
            manualOnly: item.manualOnly || selector === "redacted" || Object.keys(command.context.scopeOverrides).length > 0 });
        }
      }
    }
  });
  return data;
}

/** Discover and extract only; no inventory calls, decision reads, or command execution. */
export async function scanEvidence({ agentDir, sessionsRoot, detectors, onDiagnostic,
  signal, readOnly = false, read = readSession }: EvidenceScanOptions): Promise<EvidenceScan> {
  signal?.throwIfAborted();
  const active = new Map<string, EvidenceDetector>();
  for (const detector of [...detectors].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(detector.id) || !Number.isSafeInteger(detector.version) || detector.version < 1 || active.has(detector.id)) {
      throw new Error("Invalid evidence detector registration");
    }
    active.set(detector.id, detector);
  }
  const registry = digest(JSON.stringify([shellParserVersion, [...active.values()].map(({ id, version }) => [id, version])]));
  const agent = resolve(agentDir ?? (await import("@earendil-works/pi-coding-agent")).getAgentDir());
  signal?.throwIfAborted();
  const cache = await prepareCache(agent, readOnly);
  const evidence: CachedEvidence[] = [];
  let sessions = 0;
  let cacheHits = 0;
  let sessionReads = 0;
  let unstableSessions = 0;

  function withReferences(file: SessionFile, stamp: Stamp, entries: Datum[]): CachedEvidence[] {
    const project = dirname(file.path) === file.root ? undefined : basename(dirname(file.path));
    return entries.map(({ callIndex, ...entry }) => ({ ...entry, project, reference: { file, stamp, callIndex } }));
  }

  async function scanFile(file: SessionFile): Promise<CachedEvidence[]> {
    signal?.throwIfAborted();
    const stamp = await getStamp(file);
    if (!stamp) {
      unstableSessions++;
      return [];
    }
    // The hashed filename binds the snapshot to the path without copying it into the cache.
    const path = cache && join(cache, `${digest(file.path)}.json`);
    const cached = path ? await load(path, stamp, registry, active) : undefined;
    if (cached && equalStamp(await getStamp(file), stamp)) {
      signal?.throwIfAborted();
      cacheHits++;
      return withReferences(file, stamp, cached);
    }
    signal?.throwIfAborted();
    sessionReads++;
    let complete = true;
    const calls = await read(file, (diagnostic) => {
      if (diagnostic.code !== "unknown-entry") complete = false;
      onDiagnostic?.(diagnostic);
    }, signal);
    if (!equalStamp(await getStamp(file), stamp)) {
      unstableSessions++;
      return [];
    }
    signal?.throwIfAborted();
    const entries = extract(calls, active);
    if (path && complete && !readOnly) await save(path, stamp, registry, entries);
    if (!complete) unstableSessions++;
    return withReferences(file, stamp, entries);
  }

  const jobs: SessionFile[] = [];
  async function flush() {
    for (const result of await Promise.allSettled(jobs.splice(0).map(scanFile))) {
      if (result.status === "rejected") throw result.reason;
      for (const item of result.value) evidence.push(item);
    }
  }
  for await (const file of discoverSessions({ root: sessionsRoot ?? join(agent, "sessions"), onDiagnostic, signal })) {
    signal?.throwIfAborted();
    sessions++;
    jobs.push(file);
    if (jobs.length === concurrency) await flush();
  }
  await flush();
  signal?.throwIfAborted();
  return { evidence, sessions, cacheHits, sessionReads, unstableSessions };
}

/**
 * Resolve one provenance reference on demand. Re-detect the item before trusting its cached attribution.
 *
 * Pi appends to a session that is still open, so a grown file is normal. If the
 * file is the same inode and only grew, re-read it and accept the one call
 * with the recorded timestamp (and call id, when known). Callers still compare
 * the command, cwd and result before acting. Truncated or replaced files fail.
 */
export async function readEvidenceCall(reference: EvidenceReference, signal?: AbortSignal,
  expected?: { readonly timestamp: number; readonly callId?: string }): Promise<ShellCall | undefined> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(reference.callIndex) || reference.callIndex < 0) return undefined;
  const before = await getStamp(reference.file);
  if (!before) return undefined;
  const unchanged = equalStamp(before, reference.stamp);
  const grown = !unchanged && expected !== undefined && sameInode(before, reference.stamp) && before.size > reference.stamp.size;
  if (!unchanged && !grown) return undefined;
  const calls = await readSession(reference.file, undefined, signal);
  const after = await getStamp(reference.file);
  // Pi often appends again while we read. Same inode that only grew is still this file.
  if (!after || !sameInode(after, before) || after.size < before.size) return undefined;
  if (unchanged && equalStamp(after, before)) return calls[reference.callIndex];
  return findGrownCall(calls, reference.callIndex, expected);
}

function findGrownCall(calls: readonly ShellCall[], callIndex: number, expected?: { readonly timestamp: number; readonly callId?: string }) {
  if (!expected) return undefined;
  const realId = expected.callId && expected.callId !== String(callIndex) ? expected.callId : undefined;
  if (realId) {
    const matching = calls.filter((call) => call.callId === realId && call.timestamp === expected.timestamp);
    return matching.length === 1 ? matching[0] : undefined;
  }
  const matching = calls.filter((call) => call.timestamp === expected.timestamp);
  if (matching.length === 1) return matching[0];
  const atIndex = calls[callIndex];
  return atIndex?.timestamp === expected.timestamp ? atIndex : undefined;
}
