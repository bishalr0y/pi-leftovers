import type { InstallEvidence, ParsedCommand, ShellCall } from "../contracts.ts";
import { parseShellCall, type ShellSegment } from "../split.ts";
import type { ManagerAdapter } from "./types.ts";

/**
 * Report-only evidence for `curl … | sh` style installers. Nothing is fetched,
 * replayed or probed, and no installed package is inferred: these rows are
 * always "unknown" with investigation guidance, never a removal plan.
 */

const scope = "manual-investigation";
const shells = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const host = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/;

export interface InstallerPipeline {
  readonly downloader: "curl" | "wget";
  readonly host: string;
  /** Scheme, host and path with userinfo, query, fragment and secret-like path parts removed. */
  readonly url: string;
  readonly shell: string;
  readonly sudo: boolean;
}

function base(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Redact anything in a URL path that may be a credential; drop userinfo, query and fragment entirely. */
export function redactUrl(value: string): { host: string; url: string } | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || !host.test(url.hostname)) return undefined;
  const path = url.pathname.split("/").map((part) => {
    if (!part) return part;
    let decoded = part;
    try { decoded = decodeURIComponent(part); } catch { /* keep raw */ }
    const secretish = /[A-Za-z0-9_-]{20,}/.test(decoded) || /token|secret|passw|auth|key|sig/i.test(decoded) || !/^[A-Za-z0-9._~+-]+$/.test(decoded);
    return secretish ? "<redacted>" : decoded;
  }).join("/");
  const hidden = url.username || url.password || url.search || url.hash ? " <credentials/query redacted>" : "";
  return { host: url.hostname, url: `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}${path}${hidden}` };
}

function downloadUrl([tool, ...args]: readonly string[]): string | undefined {
  const urls = args.filter((arg) => /^https?:\/\//i.test(arg));
  if (urls.length !== 1) return undefined;
  if (tool === "curl") {
    // Writing to a file is a download, not a pipeline install.
    if (args.some((arg) => /^(?:-[A-Za-z]*[oO][A-Za-z]*|--output(?:=.*)?|--remote-name(?:-all)?|--output-dir(?:=.*)?)$/.test(arg))) return undefined;
    return urls[0];
  }
  if (tool === "wget") {
    // wget writes to a file unless its document output is explicitly stdout.
    const stdout = args.some((arg, i) => /^-[A-Za-z]*O-$/.test(arg) || arg === "--output-document=-"
      || ((/^-[A-Za-z]*O$/.test(arg) || arg === "--output-document") && args[i + 1] === "-"));
    return stdout ? urls[0] : undefined;
  }
  return undefined;
}

function runsStdin([program, ...args]: readonly string[]): string | undefined {
  const name = base(program ?? "");
  if (!shells.has(name)) return undefined;
  for (const arg of args) {
    if (arg === "-s" || arg === "-" || arg === "--") return name; // remaining words are script arguments
    if (!/^-[A-Za-z]+$/.test(arg) || arg.includes("c")) return undefined; // a script file or -c string, not stdin
  }
  return name;
}

/** Find literal downloader→shell pipelines in one shell call (pure; never fetches). */
export function findInstallerPipelines(call: ShellCall): Array<InstallerPipeline & { readonly segment: ShellSegment }> {
  const segments = parseShellCall(call);
  const found: Array<InstallerPipeline & { segment: ShellSegment }> = [];
  segments.forEach((segment, i) => {
    const next = segments[i + 1];
    if (segment.after !== "|" || next?.before !== "|" || next.shellDepth !== segment.shellDepth) return;
    if (segment.uncertainty.includes("expansion") || next.uncertainty.includes("expansion")) return;
    const tool = base(segment.argv[0] ?? "");
    if (tool !== "curl" && tool !== "wget") return;
    const raw = downloadUrl([tool, ...segment.argv.slice(1)]);
    const shell = runsStdin(next.argv);
    const safe = raw ? redactUrl(raw) : undefined;
    if (!safe || !shell) return;
    found.push({ downloader: tool, host: safe.host, url: safe.url, shell, sudo: segment.context.sudo || next.context.sudo, segment });
  });
  return found;
}

function sameSegment(a: ParsedCommand, b: ParsedCommand): boolean {
  return a.argv.length === b.argv.length && a.argv.every((arg, i) => arg === b.argv[i]) && a.context.cwd === b.context.cwd
    && (a as ShellSegment).shellDepth === (b as ShellSegment).shellDepth && (a as ShellSegment).before === (b as ShellSegment).before;
}

export function detectShellInstaller(command: ParsedCommand): readonly InstallEvidence[] {
  const { call } = command;
  if (call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0)) return [];
  return findInstallerPipelines(call).filter(({ segment }) => sameSegment(segment, command)).map(({ host: name }) => ({
    manager: "shell-installer", command, requestedName: name, normalizedName: name, identity: null,
    uncertainty: command.uncertainty, manualOnly: true,
  }));
}

export const shellInstallerAdapter: ManagerAdapter = {
  id: "shell-installer",
  detectorVersion: 1,
  detect: detectShellInstaller,
  isCacheableName: (name) => name.length <= 253 && host.test(name),
  // No binaries are run and no inventory exists for an arbitrary script.
  runtime: async () => ({ trustedRoots: [], binDirectories: [] }),
  probeDefinitions: () => [],
  async inspectCurrent(names) {
    return { status: "ok", scope, inspections: names.map((normalizedName) => ({
      status: "unknown", identity: { manager: "shell-installer", scope, normalizedName },
      reason: "a downloaded shell script cannot be inspected; investigate what it installed",
    })) };
  },
  async revalidate(expected) {
    return { status: "unknown", identity: { manager: expected.manager, scope: expected.scope, normalizedName: expected.normalizedName },
      reason: "a downloaded shell script cannot be inspected" };
  },
  plan: () => ({ kind: "manual", reason: "Shell installers have no uninstall command. Check the installer's documentation for removal steps." }),
  describeSource(evidence) {
    const match = findInstallerPipelines(evidence.command.call).find(({ host: name, segment }) =>
      name === evidence.normalizedName && sameSegment(segment, evidence.command));
    if (!match) return `<installer from ${evidence.normalizedName}>`;
    return `${match.downloader} ${match.url} | ${match.sudo ? "sudo " : ""}${match.shell}   (for investigation only; do not re-run)`;
  },
};
