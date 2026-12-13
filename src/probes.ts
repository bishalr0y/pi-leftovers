import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import type { ProbeResult, ReadOnlyProbe } from "./contracts.ts";

type UnknownReason = Extract<ProbeResult, { status: "unknown" }>["reason"];
const unknown = (reason: UnknownReason): ProbeResult => ({ status: "unknown", reason });

export interface ProbeDefinition {
  readonly id: string;
  /** Executable basename, resolved only inside configured trusted directories. */
  readonly program: string;
  /** Interpreter basenames used via PATH by this program, if any. */
  readonly helpers?: readonly string[];
  /** Set only for audited, read-only invocations with offline/hook controls. */
  readonly offline: boolean;
  /** Validate untrusted parameters, and build a fixed read-only argv. */
  readonly args: (parameters: readonly string[]) => readonly string[] | undefined;
  readonly validateOutput: (stdout: string) => boolean;
}

const reservedEnv = new Set([
  "PATH", "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "TMPDIR", "LANG", "LC_ALL", "CI", "NO_COLOR", "NO_UPDATE_NOTIFIER",
]);

export interface TrustedCommandOptions {
  /** Caller's trusted installation roots, never paths from session history. */
  readonly trustedRoots: readonly string[];
  /** Ordered trusted PATH entries contained by those roots. Never inherits PATH. */
  readonly binDirectories: readonly string[];
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /**
   * Extra uppercase environment entries. Never overrides PATH/HOME/scratch dirs.
   * Homebrew uses this for HOMEBREW_NO_AUTO_UPDATE and related offline flags.
   */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface InventoryProbeOptions extends TrustedCommandOptions {
  readonly definitions: readonly ProbeDefinition[];
}

type PinnedProgram = { readonly executable: string; readonly executableStamp: string };
type TrustedCommand = {
  readonly program: string;
  readonly helpers?: readonly string[];
  readonly args: readonly string[];
  readonly expected?: PinnedProgram;
};

function osReason(error: unknown): UnknownReason {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "unavailable";
  if (code === "EACCES" || code === "EPERM") return "denied";
  if (code === "ELOOP") return "unsafe";
  return "failed";
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function directory(path: string): Promise<string | undefined> {
  if (!isAbsolute(path) || path.includes(delimiter) || path.includes("\0")) return undefined;
  const canonical = await realpath(path);
  if (canonical.includes(delimiter) || !(await stat(canonical)).isDirectory()) return undefined;
  return canonical;
}

async function resolveProgram(program: string, bins: string[], roots: string[]): Promise<{ path: string; stamp: readonly unknown[] } | { reason: UnknownReason }> {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(program)) return { reason: "unsafe" };
  for (const bin of bins) {
    let path: string;
    try {
      path = await realpath(join(bin, program));
    } catch (error) {
      const reason = osReason(error);
      if (reason === "unavailable") continue;
      return { reason };
    }
    if (!roots.some((root) => contains(root, path))) return { reason: "unsafe" };
    const file = await stat(path);
    if (!file.isFile()) return { reason: "unsafe" };
    await access(path, constants.X_OK);
    return { path, stamp: [path, file.dev, file.ino, file.size, file.mode, file.ctimeMs, file.mtimeMs] };
  }
  return { reason: "unavailable" };
}

function extraEnvironment(extraEnv: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (!extraEnv) return undefined;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraEnv)) {
    if (reservedEnv.has(key)) continue;
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || typeof value !== "string"
      || value.length > 256 || !/^[A-Za-z0-9._/=:+-]*$/.test(value)) {
      throw new Error("Invalid extra environment");
    }
    env[key] = value;
  }
  return env;
}

function collect({ executable, executableStamp }: PinnedProgram, args: readonly string[], cwd: string, bins: string[],
  timeoutMs: number, cap: number, extraEnv: Record<string, string> | undefined, signal?: AbortSignal): Promise<ProbeResult> {
  if (signal?.aborted) return Promise.resolve(unknown("cancelled"));
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...extraEnv,
        PATH: bins.join(delimiter), HOME: cwd, XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd,
        TMPDIR: cwd, LANG: "C", LC_ALL: "C", CI: "true", NO_COLOR: "1", NO_UPDATE_NOTIFIER: "1",
      },
    });
    let failure: UnknownReason | undefined;
    let bytes = 0;
    const chunks: Buffer[] = [];
    function stop(reason: UnknownReason) {
      if (failure) return;
      failure = reason;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
    function receive(chunk: Buffer, keep: boolean) {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > cap) stop("output-limit");
      else if (keep) chunks.push(chunk);
    }
    const abort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => receive(chunk, true));
    child.stderr.on("data", (chunk: Buffer) => receive(chunk, false));
    child.stdout.on("error", () => stop("failed"));
    child.stderr.on("error", () => stop("failed"));
    child.once("error", (error) => stop(osReason(error)));
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(failure ? unknown(failure) : code === 0
        ? { status: "ok", executable, executableStamp, stdout: Buffer.concat(chunks).toString("utf8") }
        : unknown("failed"));
    });
  });
}

/** Internal process boundary. Callers must enforce their operation-specific argv allowlist. */
export function createTrustedCommandRunner(options: TrustedCommandOptions) {
  const trustedRoots = [...options.trustedRoots];
  const binDirectories = [...options.binDirectories];
  const extraEnv = extraEnvironment(options.extraEnv);
  const { timeoutMs = 5000, maxOutputBytes = 1024 * 1024 } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
    || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 4 * 1024 * 1024) {
    throw new RangeError("Invalid subprocess limits");
  }

  return async ({ program, helpers = [], args, expected }: TrustedCommand, signal?: AbortSignal): Promise<ProbeResult> => {
    if (signal?.aborted) return unknown("cancelled");
    if (process.platform !== "linux" && process.platform !== "darwin") return unknown("unsafe");
    let scratch: string | undefined;
    try {
      const roots = await Promise.all(trustedRoots.map(directory));
      const bins = await Promise.all(binDirectories.map(directory));
      if (!roots.length || !bins.length || !roots.every((path) => path !== undefined)
        || !bins.every((path) => path !== undefined) || !bins.every((path) => roots.some((root) => contains(root, path)))) {
        return unknown("unsafe");
      }
      scratch = await mkdtemp(join(tmpdir(), "pi-leftovers-probe-"));
      const resolved = await resolveProgram(program, bins, roots);
      if ("reason" in resolved) return unknown(resolved.reason);
      const stamps = [resolved.stamp];
      for (const helper of helpers) {
        const resolvedHelper = await resolveProgram(helper, bins, roots);
        if ("reason" in resolvedHelper) return unknown(resolvedHelper.reason);
        stamps.push(resolvedHelper.stamp);
      }
      const executableStamp = createHash("sha256").update(JSON.stringify(stamps)).digest("hex");
      if (expected && (resolved.path !== expected.executable || executableStamp !== expected.executableStamp)) return unknown("unsafe");
      return await collect({ executable: resolved.path, executableStamp }, args, scratch, bins, timeoutMs, maxOutputBytes, extraEnv, signal);
    } catch (error) {
      return unknown(osReason(error));
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  };
}

/** Run only trusted adapter definitions. This is not a sandbox for untrusted binaries. */
export function createInventoryProbe(options: InventoryProbeOptions): ReadOnlyProbe {
  const definitions = new Map(options.definitions.map((definition) => [definition.id, definition]));
  if (definitions.size !== options.definitions.length) throw new Error("Duplicate inventory probe ID");
  const run = createTrustedCommandRunner(options);
  return {
    async run(request, signal) {
      if (signal?.aborted) return unknown("cancelled");
      const definition = definitions.get(request.id);
      if (!definition?.offline || (request.context !== undefined && request.context !== "local")
        || !Array.isArray(request.parameters) || request.parameters.length > 32
        || request.parameters.some((arg) => typeof arg !== "string" || arg.length > 4096 || arg.includes("\0"))) return unknown("unsafe");
      let args: readonly string[] | undefined;
      try { args = definition.args(request.parameters); } catch { return unknown("unsafe"); }
      if (!args) return unknown("unsafe");
      const result = await run({ program: definition.program, helpers: definition.helpers, args }, signal);
      if (result.status === "unknown") return result;
      try { return definition.validateOutput(result.stdout) ? result : unknown("bad-output"); }
      catch { return unknown("bad-output"); }
    },
  };
}
