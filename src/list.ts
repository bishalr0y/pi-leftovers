import { basename } from "node:path";
import { reconcile, type Confidence, type ReconcileEvidence, type ReconciledCandidate } from "./confidence.ts";
import type { Inspection, InstallIdentity, ReadOnlyProbe } from "./contracts.ts";
import { displayText } from "./display.ts";
import { confirmInstall } from "./install-results.ts";
import { readEvidenceCall, scanEvidence, type CachedEvidence, type EvidenceScanOptions } from "./evidence-cache.ts";
import { managerAdapters } from "./managers/index.ts";
import { evidenceDetector, type ManagerAdapter } from "./managers/types.ts";
import { createInventoryProbe, type TrustedCommandOptions } from "./probes.ts";

export { displayText };

/** Builds the read-only probe for one adapter. Tests inject fakes; production runs trusted local binaries. */
export type ProbeFactory = (adapter: ManagerAdapter, runtime: TrustedCommandOptions) => ReadOnlyProbe;
const defaultProbe: ProbeFactory = (adapter, runtime) => createInventoryProbe({ ...runtime, definitions: adapter.probeDefinitions() });

type Attribution = ReconcileEvidence & { readonly source: CachedEvidence; readonly confirmed?: boolean };

export interface LeftoversList {
  readonly candidates: readonly ReconciledCandidate<Attribution>[];
  readonly sessions: number;
  readonly cacheHits: number;
  readonly unstableSessions: number;
  readonly unavailable: ReadonlyMap<string, string>;
}

function summarize(source: CachedEvidence, scope: string | undefined): Attribution {
  const { manager, normalizedName, selector, reference, sudo, uncertainty, manualOnly } = source;
  return {
    source, manager, normalizedName, requestedName: normalizedName, manualOnly, uncertainty,
    requestedVersion: typeof selector === "object" ? selector.exact : selector === "latest" ? "latest" : undefined,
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

export async function scanLeftovers({ registry = managerAdapters, createProbe = defaultProbe, now, kept, all, ...options }: Omit<EvidenceScanOptions, "detectors"> & {
  readonly registry?: readonly ManagerAdapter[];
  readonly createProbe?: ProbeFactory;
  readonly now?: () => number;
  readonly kept?: readonly InstallIdentity[];
  readonly all?: boolean;
} = {}): Promise<LeftoversList> {
  const scan = await scanEvidence({ ...options, detectors: registry.map(evidenceDetector) });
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
  for (const adapter of registry) {
    signal?.throwIfAborted();
    const id = adapter.id;
    const targets = names.get(id);
    if (!targets?.size) continue; // never probe a manager that no evidence references
    try {
      const runtime = await adapter.runtime();
      if (!runtime) {
        unavailable.set(id, `${id} is not available in a trusted location on this machine.`);
        continue;
      }
      const base = createProbe(adapter, runtime);
      const probe: ReadOnlyProbe = { run: (request, own) => base.run(request, own ?? signal) };
      const result = await adapter.inspectCurrent([...targets], probe, signal);
      if (result.status === "ok") {
        currentScopes.set(id, result.scope);
        for (const item of result.inspections) inventory.push(item);
      } else unavailable.set(id, result.reason);
    } catch (error) {
      // One manager failing must not hide the others; cancellation still stops the whole scan.
      if (signal?.aborted) throw error;
      unavailable.set(id, `${id} inspection failed unexpectedly.`);
    }
  }
  signal?.throwIfAborted();
  const evidence = scan.evidence.map((item) => summarize(item, currentScopes.get(item.manager)));
  const reconcileCurrent = () => reconcile({ evidence, inspections: inventory, kept, all, now });
  let candidates = reconcileCurrent();
  // Re-read only the selected attribution, never trust cached output or infer
  // success from the exit code of tail. Reconcile again to retain group checks.
  let changed = false;
  for (const candidate of candidates) {
    const { evidence: item, inspection } = candidate;
    if (candidate.visibility !== "visible" || inspection?.status !== "installed"
      || !["brew", "npm", "go", "cargo", "pip"].includes(item.manager) || item.uncertainty.join() !== "execution"
      || item.source.sudo || (item.manager !== "pip" && (item.source.selector === "redacted" || item.selectorUnverified))) continue;
    const adapter = registry.find(a => a.id === item.manager);
    try {
      const call = await readEvidenceCall(item.source.reference, signal, { timestamp: item.source.timestamp });
      if (!adapter || !call || call.timestamp !== item.source.timestamp || !confirmInstall(call, adapter, inspection)) continue;
      const confirmed = confirmInstall(call, adapter, inspection)!;
      evidence[evidence.indexOf(item)] = { ...item, confirmed: true, manualOnly: false, uncertainty: [],
        requestedVersion: confirmed.requestedVersion, selectorUnverified: false,
        command: { ...item.command, uncertainty: [] } };
      changed = true;
    } catch { signal?.throwIfAborted(); }
  }
  if (changed) candidates = reconcileCurrent();
  return {
    candidates,
    sessions: scan.sessions, cacheHits: scan.cacheHits, unstableSessions: scan.unstableSessions, unavailable,
  };
}

const labels: Record<Confidence, string> = { high: "High", medium: "Medium", unknown: "Unknown", gone: "Gone", "probably-yours": "Probably yours" };
const rowLimit = 100;

export function candidateHeader({ evidence, inspection, identity, confidence }: LeftoversList["candidates"][number]): string {
  const version = inspection?.status === "installed" ? inspection.fingerprint.version : evidence.requestedVersion;
  const name = displayText(evidence.normalizedName);
  const spec = version ? `${name}@${displayText(version)}` : `${name} (version unknown)`;
  const date = new Date(evidence.source.timestamp);
  const time = Number.isFinite(date.getTime()) ? date.toISOString() : "date unknown";
  return `${labels[confidence]} | ${displayText(evidence.manager)} ${spec} | ${displayText(identity?.scope ?? "scope unknown")} | ${displayText(evidence.source.project ?? "project unknown")} | ${time}`;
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
  for (const [manager, reason] of unavailable) lines.push(`${displayText(manager)} inventory unavailable: ${displayText(reason)}`);
  if (!visible.length) lines.push("No installs to list.");
  for (const candidate of visible.slice(0, rowLimit)) {
    const reason = unavailable.get(candidate.evidence.manager) ? "Current installation could not be checked." : candidate.reason;
    const cautions = candidate.removal.reasons.filter((item) => item !== candidate.reason);
    lines.push(`\n${candidateHeader(candidate)}`);
    lines.push(`  ${displayText(reason)}${cautions.length ? ` ${displayText(cautions.join(" "))}` : ""}`);
  }
  return lines.join("\n");
}
