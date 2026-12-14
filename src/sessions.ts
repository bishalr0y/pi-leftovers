import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { installResults } from "./install-results.ts";
import type { ShellCall } from "./contracts.ts";

export interface SessionDiagnostic {
  readonly path: string;
  readonly line?: number;
  readonly code: "unreadable" | "unsafe-path" | "invalid-header" | "malformed" | "unknown-entry" | "conflicting-call" | "incomplete";
}

type Report = (diagnostic: SessionDiagnostic) => void;
type Row = Record<string, unknown>;

export interface SessionScanOptions {
  /** Override the sessions directory itself, not Pi's agent directory. */
  readonly root?: string;
  readonly onDiagnostic?: Report;
  readonly signal?: AbortSignal;
}

export interface SessionFile {
  readonly root: string;
  readonly path: string;
}

function row(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function errorCode(error: unknown): string | undefined {
  const code = row(error)?.code;
  return typeof code === "string" ? code : undefined;
}

function diagnosticForRead(error: unknown): SessionDiagnostic["code"] {
  return errorCode(error) === "ELOOP" ? "unsafe-path" : "unreadable";
}

/** Pi uses one project directory per cwd. Also accept files directly in an override root. */
export async function* discoverSessions({ root, onDiagnostic = () => {}, signal }: SessionScanOptions = {}): AsyncGenerator<SessionFile> {
  signal?.throwIfAborted();
  const requested = resolve(root ?? join((await import("@earendil-works/pi-coding-agent")).getAgentDir(), "sessions"));
  let canonical: string;
  try {
    // Resolve the configured agent directory (which may be stowed), but never
    // follow a symlink for the sessions root, a project directory, or a log.
    canonical = join(await realpath(dirname(requested)), basename(requested));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") onDiagnostic({ path: requested, code: diagnosticForRead(error) });
    return;
  }

  async function* entries(directory: string, atRoot: boolean): AsyncGenerator<SessionFile> {
    signal?.throwIfAborted();
    let children;
    try {
      if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
        onDiagnostic({ path: directory, code: "unsafe-path" });
        return;
      }
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!atRoot || errorCode(error) !== "ENOENT") onDiagnostic({ path: directory, code: diagnosticForRead(error) });
      return;
    }
    children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const child of children) {
      signal?.throwIfAborted();
      const path = join(directory, child.name);
      if (child.isSymbolicLink()) {
        onDiagnostic({ path, code: "unsafe-path" });
      } else if (child.isFile() && child.name.endsWith(".jsonl")) {
        yield { path, root: canonical };
      } else if (atRoot && child.isDirectory()) {
        yield* entries(path, false);
      }
    }
  }
  yield* entries(canonical, true);
}

async function* lines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let tail = "";
  for await (const chunk of chunks) {
    const parts = chunk.split("\n");
    if (parts.length === 1) {
      tail += chunk;
      continue;
    }
    yield tail + parts[0];
    for (let index = 1; index < parts.length - 1; index++) yield parts[index];
    tail = parts[parts.length - 1];
  }
  if (tail) yield tail;
}

const supportedVersions = new Set<unknown>([undefined, 1, 2, 3]);
const knownEntries = new Set([
  "model_change", "thinking_level_change", "usage", "compaction", "context_edit",
  "branch_summary", "custom", "custom_message", "label", "session_info",
]);
const ignoredRoles = new Set([
  "user", "system", "bashExecution", "hookMessage", "custom", "branchSummary", "compactionSummary",
]);

type Call = Pick<ShellCall, "callId" | "command" | "timestamp">;
type Result = ShellCall["result"];

function callTime(message: Row, entry: Row): number | undefined {
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) return message.timestamp;
  const time = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

function cargoReceipt(text: string): Result["cargoReceipt"] {
  // Only the final, consecutive install + success lines, never arbitrary mentions.
  const match = /(?:^|\n)[ \t]*Installing (\/[^\r\n]{1,1024})\r?\n[ \t]*Installed package `([A-Za-z][A-Za-z0-9_-]{0,63}) v(\d{1,6}\.\d{1,6}\.\d{1,6})` \(executable `\2`\)[ \t]*(?:\r?\n)?$/.exec(text);
  return match ? { binary: match[1], name: match[2], version: match[3] } : undefined;
}

function bashResult(message: Row, finished: number | undefined): Result | undefined {
  if (typeof message.isError !== "boolean") return undefined;
  const content = Array.isArray(message.content) ? row(message.content.at(-1)) : undefined;
  // Pi's builtin bash appends this status to the final text block on failure.
  // Its structured result is not always persisted in the transcript.
  const trailer = content?.type === "text" && typeof content.text === "string"
    ? /(?:^|\r?\n)Command exited with code (-?\d+)\s*$/.exec(content.text)
    : null;
  const details = row(message.details);
  const codes = [row(message.structuredContent)?.exit_code, details?.exitCode, details?.exit_code,
    trailer ? Number(trailer[1]) : undefined].filter((value): value is number => Number.isSafeInteger(value));
  const receipt = content?.type === "text" && typeof content.text === "string" && content.text.includes("Installed package")
    ? cargoReceipt(content.text) : undefined;
  const installs = content?.type === "text" && typeof content.text === "string"
    && (content.text.includes("/Cellar/") || content.text.includes("added ") || content.text.includes("Installed package")
      || content.text.includes("Successfully installed") || content.text.includes("go: ") || content.text.trim() === "")
    ? installResults(content.text, finished) : undefined;
  return { ...(installs ? { installs } : {}), isError: message.isError, exitCode: codes.find((code) => code !== 0) ?? codes[0] ?? null,
    ...(receipt ? { cargoReceipt: receipt } : {}) };
}

async function parseSession(file: SessionFile, input: AsyncIterable<string>, report: Report): Promise<ShellCall[]> {
  let header: { id: string; cwd: string } | undefined;
  let line = 0;
  const calls = new Map<string, Call>();
  const results = new Map<string, Result>();
  const conflicts = new Set<string>();
  const note = (code: SessionDiagnostic["code"]) => report({ path: file.path, line, code });

  // Read in file order, not parentId order: commands also run on abandoned branches.
  for await (const text of lines(input)) {
    line++;
    if (!text.trim()) continue;
    let entry: Row | undefined;
    try {
      entry = row(JSON.parse(text));
    } catch {
      // Invalid or truncated lines are deliberately not retained in diagnostics.
    }
    if (!header) {
      if (entry?.type !== "session" || !nonempty(entry.id) || !nonempty(entry.cwd)
        || !supportedVersions.has(entry.version)) {
        note("invalid-header");
        return [];
      }
      header = { id: entry.id, cwd: entry.cwd };
      continue;
    }
    if (!entry || !nonempty(entry.type)) {
      note("malformed");
      continue;
    }
    if (entry.type !== "message") {
      if (!knownEntries.has(entry.type)) note("unknown-entry");
      continue;
    }
    const message = row(entry.message);
    if (!message || !nonempty(message.role)) {
      note("malformed");
      continue;
    }
    if (message.role === "assistant") {
      if (!Array.isArray(message.content)) {
        note("malformed");
        continue;
      }
      for (const value of message.content) {
        const block = row(value);
        if (block?.type !== "toolCall" || block.name !== "bash") continue;
        const command = row(block.arguments)?.command;
        const timestamp = callTime(message, entry);
        if (!nonempty(block.id) || !nonempty(command) || timestamp === undefined) {
          note("malformed");
          continue;
        }
        const prior = calls.get(block.id);
        if (!prior) calls.set(block.id, { callId: block.id, command, timestamp });
        else if (prior.command !== command && !conflicts.has(block.id)) {
          conflicts.add(block.id);
          note("conflicting-call");
        }
      }
    } else if (message.role === "toolResult") {
      if (message.toolName !== undefined && message.toolName !== "bash") continue;
      const result = bashResult(message, callTime(message, entry));
      if (!nonempty(message.toolCallId) || !result) {
        note("malformed");
        continue;
      }
      const previous = results.get(message.toolCallId);
      results.set(message.toolCallId, previous ? {
        isError: previous.isError || result.isError,
        exitCode: [previous.exitCode, result.exitCode].find((code) => code !== null && code !== 0)
          ?? previous.exitCode ?? result.exitCode,
      } : result);
    } else if (!ignoredRoles.has(message.role)) {
      note("unknown-entry");
    }
  }

  if (!header) {
    note("invalid-header");
    return [];
  }
  let incomplete = false;
  const successful: ShellCall[] = [];
  for (const call of calls.values()) {
    const result = results.get(call.callId);
    if (!result) {
      incomplete = true;
      continue;
    }
    if (result.isError || (result.exitCode !== null && result.exitCode !== 0) || conflicts.has(call.callId)) continue;
    successful.push({ ...call, sessionId: header.id, cwd: header.cwd, sessionPath: file.path, result });
  }
  if (incomplete) report({ path: file.path, code: "incomplete" });
  return successful;
}

/** Read only regular, non-link JSONL files inside the discovery root. */
export async function readSession(file: SessionFile, onDiagnostic: Report = () => {}, signal?: AbortSignal): Promise<ShellCall[]> {
  signal?.throwIfAborted();
  const path = resolve(file.path);
  const root = resolve(file.root);
  const rel = relative(root, path);
  const unsafe = () => onDiagnostic({ path, code: "unsafe-path" });
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !path.endsWith(".jsonl")) {
    unsafe();
    return [];
  }
  try {
    const before = await lstat(path);
    if (!before.isFile() || await realpath(path) !== path) {
      unsafe();
      return [];
    }
    // NOFOLLOW protects the final component; recheck the path and opened inode
    // before reading any payload. NONBLOCK prevents a replaced FIFO from hanging.
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await fd.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || await realpath(path) !== path) {
        unsafe();
        return [];
      }
      const stream = fd.createReadStream({ encoding: "utf8", autoClose: false, signal });
      try {
        return await parseSession(file, stream, onDiagnostic);
      } finally {
        stream.destroy();
      }
    } finally {
      await fd.close();
    }
  } catch (error) {
    signal?.throwIfAborted();
    onDiagnostic({ path, code: diagnosticForRead(error) });
    return [];
  }
}

export async function scanSessions(options: SessionScanOptions = {}): Promise<ShellCall[]> {
  const calls: ShellCall[] = [];
  for await (const file of discoverSessions(options)) {
    for (const call of await readSession(file, options.onDiagnostic, options.signal)) calls.push(call);
  }
  return calls;
}
