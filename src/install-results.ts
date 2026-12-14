import type { InstallEvidence, InstalledInspection, ParsedCommand, ShellCall } from "./contracts.ts";
import type { ManagerAdapter } from "./managers/types.ts";
import { parseSpecifier } from "./managers/pip.ts";
import { parseShellCall, type ShellSegment } from "./split.ts";

// Output is never executed and these observations are never written to cache.
export function installResults(text: string, finished: number | undefined): ShellCall["result"]["installs"] {
  if (!finished || !Number.isSafeInteger(finished) || text.length > 65536) return;
  const brew = [...text.matchAll(/^(?:🍺[ \t]+)?(\/[^\r\n]{1,1024}\/Cellar\/[a-zA-Z0-9@+_.-]+\/[a-zA-Z0-9+_.-]+): \d+ files?, [\d.]+[KMGT]?B\r?$/gm)];
  const npm = [...text.matchAll(/^added [1-9]\d* packages? in [\d.]+m?s\r?$/gm)];
  const pip = [...text.matchAll(/^Successfully installed ([A-Za-z0-9._-]+)\r?$/gm)];
  const cargo = /^[ \t]*Installed package `([A-Za-z0-9_-]+) v(\d+\.\d+\.\d+)` \(executable `\1`\)[ \t]*(?:\r?\n)?$/.exec(text);
  return { finished, brewKeg: brew.length === 1 ? brew[0][1] : undefined, npmAdded: npm.length === 1,
    pip: pip.length === 1 ? pip[0][1] : undefined, cargo: cargo ? `${cargo[1]}@${cargo[2]}` : undefined };
}

function filter(segment: ShellSegment): boolean {
  if (segment.before !== "|" || segment.context.sudo || segment.shellDepth || segment.projectLocalExecutable) return false;
  const { argv } = segment;
  return (argv[0] === "tail" && (/^-[1-9]\d{0,3}$/.test(argv[1] ?? "")
    || (argv[1] === "-n" && /^[1-9]\d{0,3}$/.test(argv[2] ?? "") && argv.length === 3)))
    || (argv[0] === "grep" && argv[1] === "-i" && /^[A-Za-z]+$/.test(argv[2] ?? "") && argv.length === 3);
}

function install(segment: ShellSegment): boolean {
  if (segment.after !== "|" || segment.context.sudo || segment.shellDepth || segment.projectLocalExecutable) return false;
  const argv = segment.argv;
  return (argv[0] === "npm" && ["i", "install", "add"].includes(argv[1] ?? ""))
    || (["brew", "cargo", "go", "pip", "pip3"].includes(argv[0] ?? "") && argv[1] === "install")
    || (["python", "python3"].includes(argv[0] ?? "") && argv[1] === "-m" && argv[2] === "pip" && argv[3] === "install");
}

/** Parse only independent `install 2>&1 | tail/grep` pairs, including `;` batches. */
function installCommands(call: ShellCall): ShellSegment[] | undefined {
  let segments = parseShellCall(call);
  // A literal leading `cd dir &&` chain only changes the working directory.
  let lead = 0;
  while (segments[lead]?.argv[0] === "cd" && segments[lead].after === "&&" && segments[lead].argv.length === 2) lead++;
  const first = segments[lead];
  segments = segments.slice(lead);
  if (!segments.length || segments.length % 2) return;
  const commands: ShellSegment[] = [];
  for (let i = 0; i < segments.length; i += 2) {
    const command = segments[i];
    const output = segments[i + 1];
    if (!install(command) || !filter(output) || output.after && output.after !== ";"
      || i > 0 && command.before !== ";" || i === 0 && command.before !== (lead ? "&&" : null) || first !== segments[0]
      || command.uncertainty.some(flag => flag !== "execution") || output.uncertainty.some(flag => flag !== "execution")) return;
    commands.push(command);
  }
  return commands;
}

function resultMatches(manager: string, call: ShellCall, inspection: InstalledInspection): boolean {
  const result = call.result.installs!;
  const { fingerprint } = inspection;
  const { normalizedName: name, version } = fingerprint;
  switch (manager) {
    case "brew": return result.brewKeg === fingerprint.location;
    case "npm": return result.npmAdded;
    case "pip": return result.pip === `${name}-${version}` && fingerprint.immutableId?.startsWith("user|") === true;
    case "cargo": return result.cargo === `${name}@${version}` && fingerprint.instanceId?.startsWith(name + ":") === true
      && !fingerprint.instanceId.includes("|");
    case "go": return Boolean(fingerprint.filesystem && fingerprint.immutableId?.endsWith(` ${name} ${version}`));
    default: return false;
  }
}

export function confirmInstall(call: ShellCall, adapter: ManagerAdapter, inspection: InstalledInspection): InstallEvidence | undefined {
  const { installs, isError, exitCode } = call.result;
  const { installedAt, fingerprint } = inspection;
  if (!installs || isError || (exitCode !== null && exitCode !== 0) || fingerprint.manager !== adapter.id
    || installedAt === null || !Number.isFinite(installedAt) || installedAt < call.timestamp || installedAt > installs.finished
    || installs.finished - call.timestamp > 30 * 60_000 || !resultMatches(adapter.id, call, inspection)) return;
  const commands = installCommands(call);
  if (!commands) return;
  const matching: InstallEvidence[] = [];
  for (const command of commands) {
    const certain: ParsedCommand = { ...command, uncertainty: [] };
    for (const item of adapter.detect(certain)) {
      if (!item.manualOnly && !item.uncertainty.length && item.normalizedName === fingerprint.normalizedName) matching.push(item);
    }
  }
  if (matching.length !== 1) return;
  const identity = { manager: adapter.id, scope: fingerprint.scope, normalizedName: fingerprint.normalizedName };
  let evidence: InstallEvidence = { ...matching[0], identity };
  // A pip range (art>=6.0) is not an identity. Pip's own exact result line
  // (Successfully installed art-6.5) is, so pin the reviewed argv to it.
  if (adapter.id === "pip" && fingerprint.version && evidence.requestedVersion !== undefined && evidence.requestedVersion !== fingerprint.version) {
    const pinned = `${evidence.requestedName}==${fingerprint.version ?? ""}`;
    const argv = evidence.command.argv.map(arg => parseSpecifier(arg)?.normalizedName === fingerprint.normalizedName ? pinned : arg);
    if (argv.filter(arg => arg === pinned).length !== 1) return;
    evidence = { ...evidence, requestedVersion: fingerprint.version ?? undefined, command: { ...evidence.command, argv } };
  }
  const plan = adapter.plan(evidence, inspection);
  return plan.kind === (adapter.id === "go" ? "file" : "argv") ? evidence : undefined;
}
