import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { reconcile, type Confidence, type ReconcileEvidence, type ReconciledCandidate } from "./confidence.ts";
import type { Inspection } from "./contracts.ts";
import { npmEvidenceDetector, scanEvidence, type CachedEvidence, type EvidenceDetector, type EvidenceScanOptions } from "./evidence-cache.ts";
import { createNpmManager } from "./npm-inventory.ts";
import { npmProbeDefinitions } from "./npm-probes.ts";
import { createInventoryProbe } from "./probes.ts";

export interface ListingManager {
  readonly detector: EvidenceDetector;
  inspectCurrent(names: readonly string[], signal?: AbortSignal): Promise<
    { readonly status: "ok"; readonly scope: string; readonly inspections: readonly Inspection[] }
    | { readonly status: "unknown"; readonly reason: string }
  >;
}

type Attribution = ReconcileEvidence & { readonly source: CachedEvidence };

export interface LeftoversList {
  readonly candidates: readonly ReconciledCandidate<Attribution>[];
  readonly sessions: number;
  readonly cacheHits: number;
  readonly unstableSessions: number;
  readonly unavailable: ReadonlyMap<string, string>;
}

export const listingManagers: readonly ListingManager[] = [{
  detector: npmEvidenceDetector,
  async inspectCurrent(names, signal) {
    // Trust only the installation of the Node runtime that actually launched Pi,
    // not a historical or project-local PATH, npm path, or npm configuration.
    let bin: string;
    try { bin = dirname(await realpath(process.execPath)); }
    catch { return { status: "unknown", reason: "Cannot resolve the current Node installation." }; }
    if (basename(bin) !== "bin") return { status: "unknown", reason: "Node is not in a supported bin directory." };
    const runner = createInventoryProbe({ definitions: npmProbeDefinitions(), trustedRoots: [dirname(bin)], binDirectories: [bin] });
    return createNpmManager().inspectCurrent(names, runner, signal);
  },
}];

function summarize(source: CachedEvidence, scope: string | undefined): Attribution {
  const { manager, normalizedName, selector, reference, sudo, uncertainty, manualOnly } = source;
  return {
    source, manager, normalizedName, requestedName: normalizedName, manualOnly, uncertainty,
    requestedVersion: typeof selector === "object" ? selector.exact : undefined,
    selectorUnverified: selector === "redacted",
    identity: scope ? { manager, scope, normalizedName } : null,
    command: {
      call: {
        sessionId: basename(reference.file.path), sessionPath: reference.file.path, callId: String(reference.callIndex),
        timestamp: source.timestamp, result: { isError: false, exitCode: null },
      },
      context: { sudo }, uncertainty,
    },
  };
}

export async function scanLeftovers({ registry = listingManagers, now, ...options }: Omit<EvidenceScanOptions, "detectors"> & {
  readonly registry?: readonly ListingManager[];
  readonly now?: () => number;
} = {}): Promise<LeftoversList> {
  const scan = await scanEvidence({ ...options, detectors: registry.map(({ detector }) => detector) });
  const { signal } = options;
  const names = new Map<string, Set<string>>();
  for (const { manager, normalizedName } of scan.evidence) {
    const group = names.get(manager) ?? new Set<string>();
    group.add(normalizedName);
    names.set(manager, group);
  }

  const inventory: Inspection[] = [];
  const currentScopes = new Map<string, string>();
  const unavailable = new Map<string, string>();
  for (const entry of registry) {
    signal?.throwIfAborted();
    const id = entry.detector.id;
    const targets = names.get(id);
    if (!targets?.size) continue;
    const result = await entry.inspectCurrent([...targets], signal);
    if (result.status === "ok") {
      currentScopes.set(id, result.scope);
      for (const item of result.inspections) inventory.push(item);
    } else unavailable.set(id, result.reason);
  }
  signal?.throwIfAborted();
  return {
    candidates: reconcile({ evidence: scan.evidence.map((item) => summarize(item, currentScopes.get(item.manager))), inspections: inventory, now }),
    sessions: scan.sessions, cacheHits: scan.cacheHits, unstableSessions: scan.unstableSessions, unavailable,
  };
}

const labels: Record<Confidence, string> = { high: "High", medium: "Medium", unknown: "Unknown", gone: "Gone", "probably-yours": "Probably yours" };
const rowLimit = 100;

function text(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 240);
}

export function formatLeftovers({ candidates, sessions, cacheHits, unstableSessions, unavailable }: LeftoversList): string {
  const visible = candidates.filter(({ visibility }) => visibility === "visible");
  const gone = candidates.filter(({ confidence }) => confidence === "gone").length;
  const unknown = candidates.filter(({ confidence }) => confidence === "unknown").length;
  const skipped = candidates.filter(({ visibility }) => visibility !== "visible" && visibility !== "gone").length
    + Math.max(0, visible.length - rowLimit);
  const lines = [
    `Scanned ${sessions} Pi session(s) (${cacheHits} cache hit(s)): ${Math.min(rowLimit, visible.length)} shown, ${gone} gone, ${unknown} unknown, ${skipped} skipped.`,
  ];
  if (unstableSessions) lines.push(`${unstableSessions} session(s) were incomplete, unreadable, or changed during the scan.`);
  if (candidates.some(({ visibility }) => visibility === "probably-yours")) lines.push("Probably-yours installs are not shown.");
  if (visible.length > rowLimit) lines.push(`Showing the newest ${rowLimit} rows.`);
  for (const [manager, reason] of unavailable) lines.push(`${text(manager)} inventory unavailable: ${text(reason)}`);
  if (!visible.length) lines.push("No installs to list.");
  for (const candidate of visible.slice(0, rowLimit)) {
    const { evidence, inspection, identity, removal } = candidate;
    const version = inspection?.status === "installed" ? inspection.fingerprint.version : evidence.requestedVersion;
    const packageSpec = version ? `${text(evidence.normalizedName)}@${text(version)}` : `${text(evidence.normalizedName)} (version unknown)`;
    const date = new Date(evidence.source.timestamp);
    const dateText = Number.isFinite(date.getTime()) ? date.toISOString() : "date unknown";
    const reason = unavailable.get(evidence.manager) ? "Current installation could not be checked." : candidate.reason;
    const cautions = removal.reasons.filter((item) => item !== candidate.reason);
    lines.push(`\n${labels[candidate.confidence]} | ${text(evidence.manager)} ${packageSpec} | ${text(identity?.scope ?? "scope unknown")} | ${text(evidence.source.project ?? "project unknown")} | ${dateText}`);
    lines.push(`  ${text(reason)}${cautions.length ? ` ${text(cautions.join(" "))}` : ""}`);
  }
  return lines.join("\n");
}
