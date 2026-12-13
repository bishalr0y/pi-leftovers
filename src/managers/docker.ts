import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { InstallEvidence, InstallFingerprint, Inspection, ParsedCommand, ReadOnlyProbe, RemovalPlan } from "../contracts.ts";
import { displayText } from "../display.ts";
import { isNpmLocalPath as isLocalPath } from "../npm-probes.ts";
import { createInventoryProbe, createTrustedCommandRunner, type ProbeDefinition, type TrustedCommandOptions } from "../probes.ts";
import { createRemovalExecutor, type PlanValidator } from "../removal.ts";
import type { CurrentInventory, ManagerAdapter } from "./types.ts";

const digest = /^sha256:[a-f0-9]{64}$/;
const namePart = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const tagPart = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;

export type ImageRef = { readonly name: string; readonly tag?: string; readonly digest?: string; readonly normalizedName: string };

/** Parse a docker image reference. Registry hosts with a port, uppercase names and implicit latest tags are rejected. */
export function parseImageRef(raw: string): ImageRef | undefined {
  if (!raw || raw.length > 256 || raw.includes("..") || raw.includes("//") || raw.startsWith("-")) return undefined;
  const at = raw.indexOf("@");
  const digestValue = at === -1 ? undefined : raw.slice(at + 1).toLowerCase();
  const before = at === -1 ? raw : raw.slice(0, at);
  if (digestValue !== undefined && !digest.test(digestValue)) return undefined;
  const colon = before.lastIndexOf(":");
  const slash = before.lastIndexOf("/");
  const hasTag = colon > slash && colon !== -1;
  const name = (hasTag ? before.slice(0, colon) : before).toLowerCase();
  const tag = hasTag ? before.slice(colon + 1) : undefined;
  if (!name || name.startsWith("/") || name.endsWith("/") || (tag !== undefined && !tagPart.test(tag))) return undefined;
  const parts = name.split("/");
  if (parts.length > 4 || parts.some((part) => !namePart.test(part))) return undefined;
  const normalizedName = `${name}${tag ? `:${tag}` : ""}${digestValue ? `@${digestValue}` : ""}`;
  return { name, ...(tag === undefined ? {} : { tag }), ...(digestValue === undefined ? {} : { digest: digestValue }), normalizedName };
}

export const isDockerCacheableName = (value: string) => parseImageRef(value)?.normalizedName === value && value.includes(":") ;

const pullBoolean = new Set(["-q", "--quiet", "--disable-content-trust"]);
const pullValue = new Set(["--platform", "--policy"]);
const pullReject = new Set(["-a", "--all-tags"]);
const runBoolean = new Set([
  "-d", "--detach", "--rm", "-i", "--interactive", "-t", "--tty", "-it", "-ti", "--init", "--read-only", "--sig-proxy",
  "--no-healthcheck", "-P", "--publish-all", "--quiet", "-q",
]);
const runValue = new Set([
  "-e", "--env", "--env-file", "-v", "--volume", "--mount", "-p", "--publish", "--name", "-w", "--workdir", "--network",
  "--user", "-u", "--entrypoint", "-h", "--hostname", "-m", "--memory", "--cpus", "--label", "-l", "--cidfile",
  "--add-host", "--device", "--platform", "--pull", "--restart", "--runtime", "--security-opt", "--storage-opt",
  "--sysctl", "--ulimit", "--cgroup-parent", "--pid", "--ipc", "--uts", "--userns", "--group-add", "--dns", "--dns-option",
  "--dns-search", "--mac-address", "--ip", "--link", "--expose", "--log-driver", "--log-opt", "--gpus", "--shm-size",
  "--tmpfs", "-c", "--cpu-shares", "--stop-timeout", "--stop-signal", "--health-cmd", "--health-interval", "--health-retries",
]);
const runReject = new Set(["--privileged", "--network=host", "--pid=host"]);
const scopeKeys = new Set(["DOCKER_HOST", "DOCKER_CONTEXT"]);

function dockerCommand(argv: readonly string[]): { kind: "pull" | "run"; args: readonly string[] } | undefined {
  if (basename(argv[0] ?? "") !== "docker") return undefined;
  if (argv[1] === "pull") return { kind: "pull", args: argv.slice(2) };
  if (argv[1] === "image" && argv[2] === "pull") return { kind: "pull", args: argv.slice(3) };
  if (argv[1] === "run") return { kind: "run", args: argv.slice(2) };
  return undefined;
}

function takeImage(args: readonly string[], booleanFlags: Set<string>, valueFlags: Set<string>, rejectFlags: Set<string>): string | undefined {
  let options = true;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const flag = equals === -1 ? arg : arg.slice(0, equals);
      const inline = equals === -1 ? undefined : arg.slice(equals + 1);
      const clustered = flag.length > 2 && flag.startsWith("-") && !flag.startsWith("--") ? flag.slice(1).split("").map((c) => `-${c}`) : [flag];
      if (clustered.some((item) => rejectFlags.has(item) || rejectFlags.has(arg))) return undefined;
      if (clustered.every((item) => booleanFlags.has(item)) && inline === undefined) continue;
      if (clustered.length !== 1 || !valueFlags.has(clustered[0])) return undefined;
      const value = inline ?? args[++i];
      if (value === undefined) return undefined;
      if ((clustered[0] === "--network" || clustered[0] === "--pid") && value === "host") return undefined;
      continue;
    }
    positional.push(arg);
    if (positional.length > 1 && booleanFlags !== pullBoolean) break;
  }
  return positional.length === 1 || (positional.length > 1 && booleanFlags !== pullBoolean) ? positional[0] : undefined;
}

export function detectDocker(command: ParsedCommand): readonly InstallEvidence[] {
  const { argv, context, uncertainty, call } = command;
  if (call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0) || uncertainty.includes("expansion")) return [];
  const parsed = dockerCommand(argv);
  if (!parsed) return [];
  const raw = parsed.kind === "pull"
    ? takeImage(parsed.args, pullBoolean, pullValue, pullReject)
    : takeImage(parsed.args, runBoolean, runValue, runReject);
  const ref = raw ? parseImageRef(raw) : undefined;
  if (!ref) return [];
  const scopeRisk = Object.keys(context.scopeOverrides).some((key) => scopeKeys.has(key));
  const tagged = ref.tag !== undefined || ref.digest !== undefined;
  return [{
    manager: "docker", command, requestedName: raw!, normalizedName: ref.normalizedName, identity: null, uncertainty,
    ...(ref.tag ? { requestedVersion: ref.tag } : ref.digest ? { requestedVersion: ref.digest } : {}),
    manualOnly: context.sudo || uncertainty.length > 0 || scopeRisk || parsed.kind === "run" || !tagged,
  }];
}

type ListedImage = { readonly repository: string; readonly tag: string; readonly id: string; readonly digest: string };
type ListedContainer = { readonly image: string; readonly id: string };

function jsonLines<T>(stdout: string, read: (row: Record<string, unknown>) => T | undefined): T[] | undefined {
  const rows: T[] = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { return undefined; }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const row = read(value as Record<string, unknown>);
    if (row === undefined) return undefined;
    rows.push(row);
  }
  return rows;
}

export function parseDockerImages(stdout: string): ListedImage[] | undefined {
  return jsonLines(stdout, (row) => {
    const repository = row.Repository ?? row.repository;
    const tag = row.Tag ?? row.tag;
    const id = row.ID ?? row.Id ?? row.id;
    const digestValue = row.Digest ?? row.digest;
    if (typeof repository !== "string" || typeof tag !== "string" || typeof id !== "string" || typeof digestValue !== "string") return undefined;
    if ((repository !== "<none>" && !parseImageRef(`${repository}:dummy`)) || (tag !== "<none>" && !tagPart.test(tag))
      || !imageId.test(id) || (digestValue !== "<none>" && !digest.test(digestValue))) return undefined;
    return { repository, tag, id, digest: digestValue };
  });
}

export function parseDockerPs(stdout: string): ListedContainer[] | undefined {
  return jsonLines(stdout, (row) => {
    const image = row.Image ?? row.image;
    const id = row.ID ?? row.Id ?? row.id;
    if (typeof image !== "string" || typeof id !== "string" || image.length > 256 || !/^[A-Za-z0-9:./_-]{1,256}$/.test(id)) return undefined;
    return { image, id };
  });
}

export const dockerRmArgs = (reference: string) => ["image", "rm", "--", reference];

export function dockerProbeDefinitions(): ProbeDefinition[] {
  return [
    {
      id: "docker.images", program: "docker", offline: true,
      args: (parameters) => parameters.length === 0 ? ["image", "ls", "--no-trunc", "--digests", "--format", "{{json .}}"] : undefined,
      validateOutput: (stdout) => parseDockerImages(stdout) !== undefined,
    },
    {
      id: "docker.ps", program: "docker", offline: true,
      args: (parameters) => parameters.length === 0 ? ["ps", "-a", "--no-trunc", "--format", "{{json .}}"] : undefined,
      validateOutput: (stdout) => parseDockerPs(stdout) !== undefined,
    },
  ];
}

function matches(ref: ImageRef, image: ListedImage): boolean {
  if (ref.digest && image.digest !== ref.digest) return false;
  if (ref.name !== image.repository) return false;
  if (ref.tag) return image.tag === ref.tag;
  if (ref.digest) return true;
  return false;
}

function inUse(image: ListedImage, containers: readonly ListedContainer[]): boolean {
  return containers.some((container) => container.image === image.id || container.image === `${image.repository}:${image.tag}`
    || container.image === image.repository || (image.digest !== "<none>" && container.image === `${image.repository}@${image.digest}`));
}

async function inspectDaemon(scope: string, names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory> {
  const imagesReply = await probe.run({ id: "docker.images", parameters: [] }, signal);
  if (imagesReply.status !== "ok") return { status: "unknown", reason: `docker image ls: ${imagesReply.reason}` };
  const psReply = await probe.run({ id: "docker.ps", parameters: [] }, signal);
  if (psReply.status !== "ok") return { status: "unknown", reason: `docker ps: ${psReply.reason}` };
  const images = parseDockerImages(imagesReply.stdout);
  const containers = parseDockerPs(psReply.stdout);
  if (!images || !containers) return { status: "unknown", reason: "Unreadable local docker inventory." };
  const inspections: Inspection[] = [];
  for (const normalizedName of names) {
    signal?.throwIfAborted();
    const identity = { manager: "docker", scope, normalizedName };
    const ref = parseImageRef(normalizedName);
    if (!ref || !isDockerCacheableName(normalizedName)) {
      inspections.push({ status: "unknown", identity, reason: "Unsupported docker image reference." });
      continue;
    }
    const found = images.filter((image) => matches(ref, image));
    if (found.length === 0) { inspections.push({ status: "absent", identity }); continue; }
    if (found.length !== 1 || new Set(found.map((image) => image.id)).size !== 1) {
      inspections.push({ status: "unknown", identity, reason: "Multiple local images match this reference." });
      continue;
    }
    const image = found[0];
    const used = inUse(image, containers);
    const fingerprint: InstallFingerprint = {
      ...identity, version: ref.tag ?? image.tag, executable: imagesReply.executable, location: scope,
      ...(imagesReply.executableStamp ? { executableStamp: imagesReply.executableStamp } : {}),
      immutableId: image.id,
      instanceId: `${image.id}|${image.digest}|${image.repository}:${image.tag}|${used ? "in-use" : "free"}`,
    };
    inspections.push({ status: "installed", fingerprint, installedAt: null });
  }
  return { status: "ok", scope, inspections };
}

function unixSocket(value: string): string | undefined {
  if (!value.startsWith("unix://")) return undefined;
  const path = value.slice("unix://".length);
  return isAbsolute(path) && isLocalPath(path) ? path : undefined;
}

export function defaultDockerScope(env: NodeJS.ProcessEnv = process.env): { scope: string; host: string } | { reason: string } {
  const host = env.DOCKER_HOST;
  if (host) {
    if (host.startsWith("tcp://") || host.startsWith("ssh://") || host.startsWith("http")) {
      return { reason: "DOCKER_HOST points at a remote daemon." };
    }
    const path = unixSocket(host);
    if (!path) return { reason: "DOCKER_HOST is not a local unix socket." };
    try { if (!statSync(path).isSocket() && !statSync(path).isFile()) return { reason: "Local docker socket is not available." }; }
    catch { return { reason: "Local docker socket is not available." }; }
    return { scope: path, host };
  }
  const candidates = [
    "/var/run/docker.sock",
    "/run/docker.sock",
    join(homedir(), ".orbstack", "run", "docker.sock"),
    join(homedir(), ".docker", "run", "docker.sock"),
  ];
  for (const path of candidates) {
    try {
      if (isLocalPath(path) && (statSync(path).isSocket() || statSync(path).isFile())) {
        return { scope: path, host: `unix://${path}` };
      }
    } catch { /* try the next well-known socket */ }
  }
  return { reason: "No local docker socket is available." };
}

const dockerRoots = ["/opt/homebrew", "/usr/local", "/usr"];

export async function dockerRuntime(env: NodeJS.ProcessEnv = process.env): Promise<TrustedCommandOptions | undefined> {
  const scope = defaultDockerScope(env);
  if (!("scope" in scope)) return undefined;
  for (const root of dockerRoots) {
    try {
      const bin = join(realpathSync(root), "bin");
      const docker = join(bin, "docker");
      if (!statSync(docker).isFile()) continue;
      return { trustedRoots: [realpathSync(root)], binDirectories: [bin], extraEnv: { DOCKER_HOST: scope.host } };
    } catch { /* next prefix */ }
  }
  return undefined;
}

function dockerId(fingerprint: InstallFingerprint) {
  const ref = parseImageRef(fingerprint.normalizedName);
  return fingerprint.manager === "docker" && ref && isDockerCacheableName(fingerprint.normalizedName)
    && imageId.test(fingerprint.immutableId ?? "") && fingerprint.instanceId?.startsWith(`${fingerprint.immutableId}|`)
    && fingerprint.instanceId.endsWith("|free")
    ? { ref, id: fingerprint.immutableId! } : undefined;
}

export const validateDockerPlan: PlanValidator = (plan, fingerprint, approved): plan is Extract<RemovalPlan, { kind: "argv" }> => {
  const id = dockerId(fingerprint);
  const args = id ? dockerRmArgs(fingerprint.normalizedName) : [];
  return !!id && approved.get(fingerprint.scope) === fingerprint.executable
    && /^[a-f0-9]{64}$/.test(fingerprint.executableStamp ?? "")
    && fingerprint.location === fingerprint.scope && plan.kind === "argv" && plan.executable === fingerprint.executable
    && args.length === plan.args.length && args.every((arg, i) => plan.args[i] === arg);
};

export function createDockerAdapter({ scope = () => defaultDockerScope(), runtime = () => dockerRuntime() }: {
  readonly scope?: () => { scope: string; host: string } | { reason: string };
  readonly runtime?: () => Promise<TrustedCommandOptions | undefined>;
} = {}): ManagerAdapter {
  const adapter: ManagerAdapter = {
    id: "docker",
    detectorVersion: 1,
    detect: detectDocker,
    isCacheableName: isDockerCacheableName,
    runtime,
    probeDefinitions: dockerProbeDefinitions,
    async inspectCurrent(names, probe, signal) {
      const current = scope();
      return "scope" in current ? inspectDaemon(current.scope, names, probe, signal) : { status: "unknown", reason: current.reason };
    },
    async revalidate(expected, probe, signal) {
      const identity = { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName };
      if (expected.manager !== "docker" || !isLocalPath(expected.scope)) return { status: "unknown", identity, reason: "Invalid docker fingerprint." };
      const result = await inspectDaemon(expected.scope, [expected.normalizedName], probe, signal);
      if (result.status !== "ok") return { status: "unknown", identity, reason: result.reason };
      const [inspection] = result.inspections;
      if (inspection.status === "installed" && inspection.fingerprint.executable !== expected.executable) {
        return { status: "unknown", identity, reason: "The docker executable changed." };
      }
      if (inspection.status === "installed"
        && (inspection.fingerprint.immutableId !== expected.immutableId
          || inspection.fingerprint.instanceId !== expected.instanceId)) {
        return { status: "unknown", identity, reason: "The local image ID or digest changed." };
      }
      return inspection;
    },
    plan(evidence, { fingerprint }) {
      const manual = (reason: string) => ({ kind: "manual" as const, reason });
      const id = dockerId(fingerprint);
      if (!id) return manual("Image is in use, untagged, or missing a pinned digest/tag.");
      if (evidence.manager !== "docker" || evidence.normalizedName !== fingerprint.normalizedName || evidence.manualOnly
        || evidence.uncertainty.length || !detectDocker(evidence.command).some((item) => !item.manualOnly
          && item.normalizedName === fingerprint.normalizedName)) {
        return manual("Only an explicit docker pull of this reference can be removed.");
      }
      return { kind: "argv", executable: fingerprint.executable, args: dockerRmArgs(fingerprint.normalizedName) };
    },
    describeSource(evidence, selector) {
      const version = typeof selector === "object" ? `@${selector.exact}` : selector === "redacted" ? "@<selector redacted>" : "";
      const run = evidence.manualOnly && !evidence.command.argv.includes("pull");
      return `${evidence.command.context.sudo ? "sudo " : ""}docker ${run ? "run" : "pull"} ${displayText(evidence.normalizedName)}${version}`;
    },
    async createExecutor(fingerprint, state) {
      const trusted = await runtime();
      if (!trusted || fingerprint.manager !== "docker") return undefined;
      const probe = createInventoryProbe({ ...trusted, definitions: dockerProbeDefinitions() });
      const run = createTrustedCommandRunner(trusted);
      return createRemovalExecutor({
        targets: [fingerprint], state, probe, manager: adapter, validate: validateDockerPlan,
        async invoke({ plan, fingerprint: reviewed }, signal) {
          if (!reviewed.executableStamp) return { status: "unknown", reason: "unsafe" };
          return run({ program: "docker", args: plan.args, expected: { executable: plan.executable, executableStamp: reviewed.executableStamp } }, signal);
        },
      });
    },
  };
  return adapter;
}

export const dockerAdapter = createDockerAdapter();
