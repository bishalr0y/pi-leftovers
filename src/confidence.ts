import { sameFingerprint, type InstallEvidence, type InstallIdentity, type Inspection } from "./contracts.ts";

export type Confidence = "high" | "medium" | "probably-yours" | "gone" | "unknown";
export type CandidateVisibility = "visible" | "probably-yours" | "gone" | "kept";

/** The fields needed for attribution, without requiring transcript text or argv. */
export interface ReconcileEvidence extends Omit<InstallEvidence, "command"> {
  readonly selectorUnverified?: boolean;
  readonly command: {
    readonly call: Pick<InstallEvidence["command"]["call"], "sessionId" | "sessionPath" | "callId" | "timestamp" | "result">;
    readonly context: Pick<InstallEvidence["command"]["context"], "sudo">;
    readonly uncertainty: InstallEvidence["command"]["uncertainty"];
  };
}

export interface ReconciledCandidate<T extends ReconcileEvidence = InstallEvidence> {
  readonly identity: InstallIdentity | null;
  readonly evidence: T;
  readonly evidenceCount: number;
  readonly inspection: Inspection | undefined;
  readonly confidence: Confidence;
  readonly reason: string;
  readonly visibility: CandidateVisibility;
  /** Eligibility alone is not approval to run a plan. */
  readonly removal: { readonly eligible: boolean; readonly reasons: readonly string[] };
}

export interface ReconcileOptions<T extends ReconcileEvidence = InstallEvidence> {
  readonly evidence: readonly T[];
  readonly inspections: readonly Inspection[];
  /** Keeps match the exact scope; removal history never suppresses a candidate. */
  readonly kept?: readonly InstallIdentity[];
  readonly all?: boolean;
  /** Unix milliseconds; called once per reconciliation. */
  readonly now?: () => number;
}

const halfHour = 30 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;
const timeCaveat = "Directory mtime is a weak signal, not proof of ownership.";

function key(manager: string, scope: string | null, name: string): string {
  return JSON.stringify([manager, scope, name]);
}

function identityKey(identity: InstallIdentity): string {
  return key(identity.manager, identity.scope, identity.normalizedName);
}

function boundIdentity(item: ReconcileEvidence): InstallIdentity | null {
  const identity = item.identity;
  return identity && identity.scope && item.normalizedName && identity.manager === item.manager
    && identity.normalizedName === item.normalizedName ? identity : null;
}

function knownTime(value: number | null, now: number): value is number {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= now;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cautionKey(item: ReconcileEvidence): string {
  const { command } = item;
  const { isError, exitCode } = command.call.result;
  const failed = isError || (exitCode !== null && exitCode !== 0);
  const flags = (item.manualOnly ? 1 : 0) + (command.context.sudo ? 2 : 0) + (failed ? 4 : 0) + (item.selectorUnverified ? 8 : 0);
  return JSON.stringify([flags.toString(16), [...new Set([...item.uncertainty, ...command.uncertainty])].sort().join(",")]);
}

function compareEvidence(a: ReconcileEvidence, b: ReconcileEvidence, now: number): number {
  const x = a.command.call;
  const y = b.command.call;
  const xTime = knownTime(x.timestamp, now) ? x.timestamp : -1;
  const yTime = knownTime(y.timestamp, now) ? y.timestamp : -1;
  return yTime - xTime || compareText(x.sessionId, y.sessionId) || compareText(x.sessionPath, y.sessionPath)
    || compareText(x.callId, y.callId) || compareText(a.requestedVersion ?? "", b.requestedVersion ?? "")
    || compareText(a.requestedName, b.requestedName) || compareText(cautionKey(b), cautionKey(a));
}

function equalInspection(a: Inspection, b: Inspection): boolean {
  if (a.status === "installed" && b.status === "installed") {
    return sameFingerprint(a.fingerprint, b.fingerprint) && Object.is(a.installedAt, b.installedAt);
  }
  if (a.status === "unknown" && b.status === "unknown") return a.reason === b.reason;
  return a.status === "absent" && b.status === "absent";
}

function temporalRank(callTime: number, observed: number | null, now: number): Pick<ReconciledCandidate, "confidence" | "reason"> {
  if (!knownTime(observed, now) || !knownTime(callTime, now)) {
    return { confidence: "medium", reason: `A reliable install or command time is unavailable. ${timeCaveat}` };
  }
  const delta = observed - callTime;
  if (delta < 0) return { confidence: "probably-yours", reason: `Observed mtime predates the recorded command. ${timeCaveat}` };
  if (delta <= halfHour) return { confidence: "high", reason: `Observed mtime is within 30 minutes of the recorded command. ${timeCaveat}` };
  if (delta <= day) return { confidence: "medium", reason: `Observed mtime is more than 30 minutes but no more than 24 hours later. ${timeCaveat}` };
  return { confidence: "probably-yours", reason: `Observed mtime is more than 24 hours later; the package may have been reinstalled. ${timeCaveat}` };
}

function requestedVersionMatches(item: ReconcileEvidence, observed: string | null): boolean {
  if (item.selectorUnverified) return false;
  if (item.requestedVersion === undefined) return true;
  if (item.manager === "go" && item.requestedVersion === "latest") return !!observed && /^v\d+\.\d+\.\d+/.test(observed);
  // npm accepts v-prefixed exact versions, but inventory reports them without v.
  const requested = item.manager === "npm" ? item.requestedVersion.replace(/^v(?=\d)/, "") : item.requestedVersion;
  return requested === observed;
}

function reconcileGroup<T extends ReconcileEvidence>(group: readonly T[], identity: InstallIdentity | null, inspection: Inspection | null | undefined,
  kept: boolean, all: boolean, now: number): ReconciledCandidate<T> {
  const ordered = [...group].sort((a, b) => compareEvidence(a, b, now));
  const observed = inspection?.status === "installed" && knownTime(inspection.installedAt, now) ? inspection.installedAt : null;
  const evidence = (observed === null ? undefined : ordered.find(({ command: { call } }) =>
    knownTime(call.timestamp, now) && call.timestamp <= observed)) ?? ordered[0];
  const { call, context } = evidence.command;
  const uncertainty = new Set([...evidence.uncertainty, ...evidence.command.uncertainty]);
  const ambiguousIdentity = uncertainty.has("scope") || uncertainty.has("identity") || uncertainty.has("expansion");
  const conflictingSelectors = group.some((item) => item !== evidence
    && (item.requestedVersion !== evidence.requestedVersion || Boolean(item.selectorUnverified) !== Boolean(evidence.selectorUnverified))
    && (item.command.call.timestamp === call.timestamp || (item.command.call.sessionPath === call.sessionPath
      && item.command.call.sessionId === call.sessionId && item.command.call.callId === call.callId)));

  let confidence: Confidence = "unknown";
  let reason: string;
  if (!identity || ambiguousIdentity) reason = evidence.identity && !identity
    ? "Recorded manager or package name conflicts with its assigned identity."
    : "Package name or installation scope could not be verified.";
  else if (inspection === null) reason = "Current inventory returned conflicting results for this scope and name.";
  else if (!inspection) reason = "No inventory result for this manager, scope, and package.";
  else if (inspection.status === "unknown") reason = `Current inventory is unknown: ${inspection.reason}`;
  else if (inspection.status === "absent") {
    confidence = "gone";
    reason = "The package is no longer installed in this scope.";
  } else if (conflictingSelectors) reason = "The attributed evidence has conflicting requested versions.";
  else if (!requestedVersionMatches(evidence, inspection.fingerprint.version)) reason = "The requested version or selector does not match a verified installed version.";
  else if (uncertainty.has("execution")) reason = "Installed now, but this shell command does not establish that the install ran.";
  else ({ confidence, reason } = temporalRank(call.timestamp, observed, now));

  const reasons: string[] = [];
  if (confidence === "gone" || confidence === "unknown") reasons.push(reason);
  if (context.sudo) reasons.push("The recorded command used sudo.");
  if (uncertainty.has("execution")) reasons.push("Shell control flow does not establish that the command executed.");
  if (evidence.manualOnly) reasons.push("The detector marked this evidence as manual-only.");
  if (call.result.isError || (call.result.exitCode !== null && call.result.exitCode !== 0)) reasons.push("The recorded shell call failed.");
  if (!knownTime(call.timestamp, now)) reasons.push("The recorded command time is not reliable.");
  if (inspection?.status === "installed" && !inspection.fingerprint.version && !inspection.fingerprint.immutableId) {
    reasons.push("The installed version or immutable ID could not be verified.");
  }
  const visibility = kept ? "kept" : confidence === "gone" ? "gone"
    : confidence === "probably-yours" && !all ? "probably-yours" : "visible";
  if (kept) reasons.push("This package is kept in this scope.");
  return { identity, evidence, evidenceCount: group.length, inspection: inspection ?? undefined, confidence, reason, visibility,
    removal: { eligible: reasons.length === 0, reasons } };
}

/** Pure reconciliation: identities must be assigned to an observed scope upstream. */
export function reconcile<T extends ReconcileEvidence>({ evidence, inspections, kept = [], all = false, now = Date.now }: ReconcileOptions<T>): ReconciledCandidate<T>[] {
  const at = now();
  const keepKeys = new Set(kept.map(identityKey));
  const inventory = new Map<string, Inspection | null>();
  for (const item of inspections) {
    const id = identityKey(item.status === "installed" ? item.fingerprint : item.identity);
    const previous = inventory.get(id);
    if (previous === null) continue;
    inventory.set(id, previous && !equalInspection(previous, item) ? null : item);
  }
  const groups = new Map<string, { identity: InstallIdentity | null; items: T[] }>();
  for (const item of evidence) {
    const identity = boundIdentity(item);
    const id = key(item.manager, identity?.scope ?? null, item.normalizedName);
    const group = groups.get(id) ?? { identity, items: [] };
    group.items.push(item);
    groups.set(id, group);
  }
  return [...groups.entries()].map(([id, { identity, items }]) => ({ id, candidate: reconcileGroup(items, identity,
    identity ? inventory.get(id) : undefined, identity !== null && keepKeys.has(id), all, at) }))
    .sort((a, b) => compareEvidence(a.candidate.evidence, b.candidate.evidence, at) || compareText(a.id, b.id))
    .map(({ candidate }) => candidate);
}
