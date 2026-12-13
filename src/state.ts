import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { sameIdentity, type InstalledInspection, type InstallIdentity, type Inspection, type ShellCall } from "./contracts.ts";

const version = 1;
const maxBytes = 2 * 1024 * 1024;
const busyWarning = "Leftovers decisions are locked. If a writer crashed, verify no writer is running before clearing the stale lock.";
const corruptWarning = "Leftovers decision state is corrupt or unsupported. Restore it from a trusted copy before destructive review.";
const unsafeWarning = "Leftovers decision state is not a private regular file in a private directory.";

export interface DecisionSessionReference {
  /** Hashes identify a session and call without putting raw paths or IDs in state. */
  readonly session: string;
  readonly call: string;
  readonly timestamp: number;
}

export interface DecisionRecord {
  readonly at: number;
  readonly session: DecisionSessionReference;
}

export interface DecisionEntry {
  readonly identity: InstallIdentity;
  readonly kept?: DecisionRecord;
  readonly removals: readonly DecisionRecord[];
}

export interface DecisionState {
  readonly version: typeof version;
  readonly entries: readonly DecisionEntry[];
}

export type DecisionRead = { readonly status: "ok"; readonly canReviewDestructively: true; readonly state: DecisionState }
  | { readonly status: "blocked"; readonly canReviewDestructively: false; readonly warning: string };

export interface VerifiedRemoval {
  readonly before: InstalledInspection;
  readonly after: Inspection;
  readonly exitCode: number | null;
  readonly session: DecisionSessionReference;
}

export interface DecisionStore {
  read(): Promise<DecisionRead>;
  keep(identity: InstallIdentity, session: DecisionSessionReference, signal?: AbortSignal): Promise<void>;
  unkeep(identity: InstallIdentity, signal?: AbortSignal): Promise<void>;
  recordVerifiedRemoval(removal: VerifiedRemoval, signal?: AbortSignal): Promise<void>;
}

export class DecisionStateError extends Error {}

function hash(parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function decisionSessionReference(call: Pick<ShellCall, "sessionId" | "sessionPath" | "callId" | "timestamp">): DecisionSessionReference {
  const session = hash([call.sessionPath, call.sessionId]);
  return { session, call: hash([session, call.callId]), timestamp: call.timestamp };
}

export function keptIdentities(state: DecisionState): InstallIdentity[] {
  return state.entries.filter(({ kept }) => kept !== undefined).map(({ identity }) => identity);
}

type Row = Record<string, unknown>;
function row(value: unknown, allowed: readonly string[]): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => allowed.includes(key))
    ? value as Row : undefined;
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function validIdentity(value: unknown): value is InstallIdentity {
  const id = row(value, ["manager", "scope", "normalizedName"]);
  return typeof id?.manager === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id.manager)
    && typeof id.scope === "string" && id.scope.length > 0 && id.scope.length <= 4096 && id.scope.trim() === id.scope
    && !id.scope.includes("://") && !id.scope.startsWith("//") && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id.scope)
    && typeof id.normalizedName === "string" && id.normalizedName.length <= 512
    && /^@?[a-zA-Z0-9_][a-zA-Z0-9._:-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9._:-]*)*$/.test(id.normalizedName);
}

function validReference(value: unknown): value is DecisionSessionReference {
  const ref = row(value, ["session", "call", "timestamp"]);
  return typeof ref?.session === "string" && /^[0-9a-f]{64}$/.test(ref.session)
    && typeof ref.call === "string" && /^[0-9a-f]{64}$/.test(ref.call) && validTime(ref.timestamp);
}

function validDecision(value: unknown): value is DecisionRecord {
  const event = row(value, ["at", "session"]);
  return event !== undefined && validTime(event.at) && validReference(event.session);
}

function key({ manager, scope, normalizedName }: InstallIdentity): string {
  return JSON.stringify([manager, scope, normalizedName]);
}

function parseState(text: string): DecisionState {
  const root = row(JSON.parse(text), ["version", "entries"]);
  if (root?.version !== version || !Array.isArray(root.entries)) throw new DecisionStateError(corruptWarning);
  const seen = new Set<string>();
  const entries: DecisionEntry[] = [];
  for (const value of root.entries) {
    const entry = row(value, ["identity", "kept", "removals"]);
    if (!entry || !validIdentity(entry.identity) || (entry.kept !== undefined && !validDecision(entry.kept))
      || !Array.isArray(entry.removals) || !entry.removals.every(validDecision)) throw new DecisionStateError(corruptWarning);
    const id = key(entry.identity);
    if (seen.has(id) || (entry.kept === undefined && !entry.removals.length)) throw new DecisionStateError(corruptWarning);
    seen.add(id);
    entries.push({ identity: entry.identity, ...(entry.kept ? { kept: entry.kept } : {}), removals: entry.removals });
  }
  return { version, entries };
}

function isPrivate(stats: Stats): boolean {
  return (stats.mode & 0o077) === 0 && (process.getuid === undefined || stats.uid === process.getuid());
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function stateDirectory(agentDir: string, create: boolean): Promise<string | undefined> {
  let root: string;
  try { root = await realpath(agentDir); }
  catch (error) { if (!create && errno(error) === "ENOENT") return undefined; throw error; }
  const path = join(root, "leftovers");
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (errno(error) !== "EEXIST") throw error; }
  }
  let stat: Stats;
  try { stat = await lstat(path); }
  catch (error) { if (!create && errno(error) === "ENOENT") return undefined; throw error; }
  if (!stat.isDirectory() || !isPrivate(stat) || await realpath(path) !== path) throw new DecisionStateError(unsafeWarning);
  return path;
}

async function readState(path: string): Promise<DecisionState> {
  const state = join(path, "state.json");
  try {
    const file = await open(state, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || !isPrivate(stat) || stat.nlink !== 1 || await realpath(state) !== state) {
        throw new DecisionStateError(unsafeWarning);
      }
      if (stat.size > maxBytes) throw new DecisionStateError(corruptWarning);
      // The extra byte detects file growth without allowing an unbounded read.
      const bytes = Buffer.alloc(stat.size + 1);
      let size = 0;
      while (size < bytes.length) {
        const part = await file.read(bytes, size, bytes.length - size, null);
        if (!part.bytesRead) break;
        size += part.bytesRead;
      }
      if (size !== stat.size) throw new DecisionStateError(corruptWarning);
      return parseState(bytes.toString("utf8", 0, size));
    } finally { await file.close(); }
  } catch (error) {
    if (errno(error) === "ENOENT") {
      // Distinguish a genuinely absent file from a path that changed mid-read.
      try { await lstat(state); }
      catch (check) { if (errno(check) === "ENOENT") return { version, entries: [] }; }
      throw new DecisionStateError(unsafeWarning);
    }
    if (errno(error) === "ELOOP") throw new DecisionStateError(unsafeWarning);
    if (error instanceof SyntaxError) throw new DecisionStateError(corruptWarning);
    throw error;
  }
}

async function checkUnlocked(lock: string): Promise<void> {
  try { await lstat(lock); }
  catch (error) { if (errno(error) === "ENOENT") return; throw error; }
  throw new DecisionStateError(busyWarning);
}

async function acquire(lock: string, waitMs: number, signal?: AbortSignal): Promise<() => Promise<void>> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      if (performance.now() >= deadline) throw new DecisionStateError(busyWarning);
      await delay(15, undefined, { signal });
      continue;
    }
    const owner = await lstat(lock);
    if (!owner.isDirectory() || !isPrivate(owner)) throw new DecisionStateError(unsafeWarning);
    return async () => {
      const current = await lstat(lock);
      if (current.dev !== owner.dev || current.ino !== owner.ino) throw new DecisionStateError(busyWarning);
      await rmdir(lock);
    };
  }
}

async function writeState(dir: string, entries: DecisionEntry[], signal?: AbortSignal): Promise<void> {
  const text = `${JSON.stringify({ version, entries })}\n`;
  if (Buffer.byteLength(text) > maxBytes) throw new DecisionStateError("Leftovers decision state has reached its size limit.");
  const temp = join(dir, `.state.${randomUUID()}.tmp`);
  let created = false;
  try {
    const file = await open(temp, "wx", 0o600);
    created = true;
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
    signal?.throwIfAborted();
    await rename(temp, join(dir, "state.json"));
  } catch (error) {
    if (created) await unlink(temp).catch(() => {});
    throw error;
  }
}

export function createDecisionStore({ agentDir, now = Date.now, lockWaitMs = 2000 }: {
  readonly agentDir?: string;
  readonly now?: () => number;
  readonly lockWaitMs?: number;
} = {}): DecisionStore {
  if (!Number.isSafeInteger(lockWaitMs) || lockWaitMs < 0 || lockWaitMs > 30_000) throw new RangeError("Invalid decision lock timeout");
  const getAgent = async () => resolve(agentDir ?? (await import("@earendil-works/pi-coding-agent")).getAgentDir());
  const warning = (error: unknown) => error instanceof DecisionStateError ? error.message : "Could not access leftovers decision state.";

  async function update(change: (entries: Map<string, DecisionEntry>) => boolean, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    try {
      const dir = await stateDirectory(await getAgent(), true);
      if (!dir) throw new DecisionStateError(unsafeWarning);
      const release = await acquire(join(dir, ".state.lock"), lockWaitMs, signal);
      try {
        const state = await readState(dir);
        const entries = new Map(state.entries.map((item) => [key(item.identity), item]));
        signal?.throwIfAborted();
        if (change(entries)) await writeState(dir, [...entries.values()], signal);
      } finally { await release(); }
    } catch (error) {
      signal?.throwIfAborted();
      throw new DecisionStateError(warning(error));
    }
  }

  function identifier(value: InstallIdentity): InstallIdentity {
    // Project only identity fields even if the caller supplies a fingerprint.
    const { manager, scope, normalizedName } = value;
    const identity = { manager, scope, normalizedName };
    if (!validIdentity(identity)) throw new DecisionStateError("Invalid leftovers installation identity.");
    return identity;
  }

  function decision(ref: DecisionSessionReference): DecisionRecord {
    const { session, call, timestamp } = ref;
    const reference = { session, call, timestamp };
    const at = now();
    if (!validTime(at) || !validReference(reference)) throw new DecisionStateError("Invalid leftovers decision time or session reference.");
    return { at, session: reference };
  }

  return {
    async read() {
      try {
        const dir = await stateDirectory(await getAgent(), false);
        if (!dir) return { status: "ok", canReviewDestructively: true, state: { version, entries: [] } };
        const lock = join(dir, ".state.lock");
        await checkUnlocked(lock);
        const state = await readState(dir);
        await checkUnlocked(lock);
        return { status: "ok", canReviewDestructively: true, state };
      } catch (error) {
        return { status: "blocked", canReviewDestructively: false, warning: warning(error) };
      }
    },
    async keep(id, session, signal) {
      const identity = identifier(id);
      return update((entries) => {
        const existing = entries.get(key(identity));
        if (existing?.kept) return false;
        entries.set(key(identity), { identity, kept: decision(session), removals: existing?.removals ?? [] });
        return true;
      }, signal);
    },
    async unkeep(id, signal) {
      const identity = identifier(id);
      return update((entries) => {
        const existing = entries.get(key(identity));
        if (!existing?.kept) return false;
        if (existing.removals.length) entries.set(key(identity), { identity, removals: existing.removals });
        else entries.delete(key(identity));
        return true;
      }, signal);
    },
    async recordVerifiedRemoval(removal, signal) {
      const { before, after, session, exitCode } = removal;
      if (before.status !== "installed" || exitCode !== 0 || after.status !== "absent" || !sameIdentity(before.fingerprint, after.identity)) {
        throw new DecisionStateError("Removal was not verified absent in the original scope.");
      }
      const identity = identifier(before.fingerprint);
      return update((entries) => {
        const existing = entries.get(key(identity));
        entries.set(key(identity), { identity, ...(existing?.kept ? { kept: existing.kept } : {}), removals: [...(existing?.removals ?? []), decision(session)] });
        return true;
      }, signal);
    },
  };
}
