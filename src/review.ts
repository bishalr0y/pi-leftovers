import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { planRemoval, sameIdentity, type InstallEvidence, type InstallFingerprint, type InstallIdentity } from "./contracts.ts";
import { projectEvidenceSelector, readEvidenceCall } from "./evidence-cache.ts";
import { displayText, type LeftoversList } from "./list.ts";
import { managerAdapters } from "./managers/index.ts";
import type { ManagerAdapter, ReviewExecutor } from "./managers/types.ts";
import type { ApprovedPlan, RemovalProposal } from "./removal.ts";
import { parseShellCall } from "./split.ts";
import { decisionSessionReference, keptIdentities, type DecisionRead, type DecisionStore } from "./state.ts";

const skip = "Skip for now";
const stop = "Stop";
const keep = "Keep";
const remove = "Remove";
const done = "Done (no changes)";

type Candidate = LeftoversList["candidates"][number];
type ReviewUI = Pick<ExtensionCommandContext["ui"], "select" | "notify">;
export type { ReviewExecutor };
export interface ReviewServices {
  readonly state: DecisionStore;
  readonly registry?: readonly ManagerAdapter[];
  readonly read?: typeof readEvidenceCall;
  readonly makeExecutor?: (fingerprint: InstallFingerprint) => Promise<ReviewExecutor | undefined>;
}

function resolveEvidence(item: Candidate, call: Awaited<ReturnType<typeof readEvidenceCall>>, adapter: ManagerAdapter | undefined): InstallEvidence | undefined {
  const source = item.evidence.source;
  if (!adapter || !call || call.timestamp !== source.timestamp || source.manager !== adapter.id) return undefined;
  const matching = parseShellCall(call).flatMap((command) => adapter.detect(command)).filter((evidence) => {
    const selector = projectEvidenceSelector(evidence.requestedVersion);
    const projected = typeof selector === "object" ? selector.exact : selector;
    const expected = typeof source.selector === "object" ? source.selector.exact : source.selector;
    const flags = [...new Set([...evidence.uncertainty, ...evidence.command.uncertainty])].sort();
    const manual = evidence.manualOnly || projected === "redacted" || Object.keys(evidence.command.context.scopeOverrides).length > 0;
    return evidence.normalizedName === source.normalizedName && projected === expected && manual === source.manualOnly
      && evidence.command.context.sudo === source.sudo && flags.join() === [...source.uncertainty].sort().join();
  });
  return matching.length === 1 ? { ...matching[0], identity: item.identity } : undefined;
}

function packageSpec(candidate: Candidate): string {
  const version = candidate.inspection?.status === "installed" ? candidate.inspection.fingerprint.version : candidate.evidence.requestedVersion;
  const name = displayText(candidate.evidence.normalizedName);
  return version ? `${name}@${displayText(version)}` : `${name} (version unknown)`;
}

function when(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "date unknown";
}

/** Labeled TUI card: one fact per line so a wrapping select dialog stays readable. */
export function formatReviewPrompt(
  candidate: Candidate,
  index: number,
  total: number,
  {
    source, action, actionKind, manualCommand, sourceUnavailable = false,
  }: {
    readonly source?: string;
    readonly action?: string;
    readonly actionKind?: "file" | "argv";
    readonly manualCommand?: string;
    readonly sourceUnavailable?: boolean;
  },
): string {
  const labels: Record<Candidate["confidence"], string> = {
    high: "High — install time is close to the recorded command (not proof of ownership)",
    medium: "Medium — install time is within a day of the recorded command (not proof of ownership)",
    unknown: "Unknown — the current install could not be checked",
    gone: "Gone — not installed now",
    "probably-yours": "Probably yours — the timestamps do not line up; hidden unless you run /leftovers all",
  };
  const extra = candidate.removal.reasons.filter((reason) => reason !== candidate.reason).map(displayText);
  const next = action
    ? [
      actionKind === "file" ? "If you choose Remove, this verified file will be deleted (no shell):" : "If you choose Remove, this exact command will run (no shell):",
      `  ${action}`,
    ]
    : manualCommand
      ? ["This tool will not run a removal. Copy only after you review:", `  ${displayText(manualCommand)}`]
      : [sourceUnavailable
        ? "Manual review only; the recorded command could not be re-read. Re-scan before acting."
        : "Manual review only; verify the install in its current scope before acting."];
  return [
    `Leftovers ${index} of ${total} — ${displayText(candidate.evidence.manager)} ${packageSpec(candidate)}`,
    "",
    `Confidence: ${labels[candidate.confidence]}`,
    `Installed at: ${displayText(candidate.identity?.scope ?? "scope unknown")}`,
    `Found in: ${displayText(candidate.evidence.source.project ?? "project unknown")}`,
    `When: ${when(candidate.evidence.source.timestamp)}`,
    "",
    "What the agent ran:",
    sourceUnavailable || !source ? "  (unavailable or changed)" : `  ${source}`,
    "",
    "Why this rating:",
    `  ${displayText(candidate.reason)}`,
    ...extra.map((reason) => `  ${reason}`),
    "",
    ...next,
    "",
    "Skip leaves it. Keep hides it until you unkeep. Stop ends the review.",
  ].join("\n");
}

function actionDisplay({ plan }: RemovalProposal<ApprovedPlan>): string | undefined {
  if (plan.kind === "file") {
    const [target] = plan.targets;
    if (!target) return undefined;
    const path = `${plan.root}/${target.relativePath}`;
    return /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ? undefined : `verified ${target.kind}: ${path}`;
  }
  const fields = [plan.executable, ...plan.args];
  if (fields.some((arg) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(arg))) return undefined;
  return fields.map((arg) => /^[A-Za-z0-9_./@=+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
}

export async function reviewLeftovers(report: LeftoversList, ui: ReviewUI, {
  state, registry = managerAdapters, read = readEvidenceCall,
  makeExecutor = async (fingerprint) => registry.find(({ id }) => id === fingerprint.manager)?.createExecutor?.(fingerprint, state),
}: ReviewServices, { all = false, signal }: { all?: boolean; signal?: AbortSignal } = {}): Promise<void> {
  const adapterFor = (id: string) => registry.find((adapter) => adapter.id === id);
  const visible = report.candidates.filter((item) => item.visibility === "visible" && (all || item.confidence !== "probably-yours"));
  const keptCount = report.candidates.filter(({ visibility }) => visibility === "kept").length;
  const goneCount = report.candidates.filter(({ confidence }) => confidence === "gone").length;
  const unknownCount = visible.filter(({ confidence }) => confidence === "unknown").length;
  const hiddenCount = report.candidates.filter(({ visibility, confidence }) => visibility === "probably-yours"
    || (!all && visibility === "visible" && confidence === "probably-yours")).length;
  ui.notify(`Scanned ${report.sessions} Pi session(s): ${visible.length} to review (${unknownCount} unknown), ${goneCount} gone, ${keptCount} already kept, ${hiddenCount} probably yours hidden.`, "info");
  if (report.unstableSessions) ui.notify(`${report.unstableSessions} session(s) were incomplete, unreadable, or changed during the scan.`, "warning");
  let removed = 0;
  let kept = 0;
  let skipped = 0;
  let failed = 0;
  let unverified = 0;
  let stopped = false;
  for (const [index, candidate] of visible.entries()) {
    if (signal?.aborted) { stopped = true; break; }
    let raw: InstallEvidence | undefined;
    const reference = candidate.evidence.source.reference;
    const adapter = adapterFor(candidate.evidence.manager);
    try { raw = resolveEvidence(candidate, await read(reference, signal), adapter); }
    catch { /* Unavailable source never authorizes removal. */ }
    if (signal?.aborted) { stopped = true; break; }
    let executor: ReviewExecutor | undefined;
    let proposal: RemovalProposal<ApprovedPlan> | undefined;
    if (raw && candidate.removal.eligible && candidate.inspection?.status === "installed") {
      try {
        executor = await makeExecutor(candidate.inspection.fingerprint);
        const prepared = await executor?.prepare({ mode: "tui", evidence: raw, inspection: candidate.inspection, all, reference });
        if (prepared?.status === "ready") proposal = prepared.proposal;
      } catch { /* A failed preparation is guidance only. */ }
    }
    const action = proposal && actionDisplay(proposal);
    const verifiedManual = raw && adapter && candidate.inspection?.status === "installed" && raw.identity
      && raw.manager === adapter.id && raw.identity.manager === adapter.id
      && raw.identity.normalizedName === raw.normalizedName && sameIdentity(raw.identity, candidate.inspection.fingerprint)
      ? adapter.plan(raw, candidate.inspection) : undefined;
    const manualPlan = verifiedManual?.kind === "manual" ? verifiedManual
      : raw && adapter && candidate.inspection?.status === "installed" ? planRemoval(adapter, raw, candidate.inspection) : undefined;
    const manualCommand = manualPlan?.kind === "manual" ? manualPlan.displayCommand : undefined;
    const choices = [skip];
    if (raw?.identity) choices.push(keep);
    if (action) choices.push(remove);
    choices.push(stop);
    const choice = await ui.select(formatReviewPrompt(candidate, index + 1, visible.length, {
      source: raw && adapter ? displayText(adapter.describeSource(raw, candidate.evidence.source.selector)) : undefined,
      action, actionKind: proposal?.plan.kind === "file" ? "file" : action ? "argv" : undefined,
      manualCommand, sourceUnavailable: !raw,
    }), choices, { signal, blockedKind: action ? "permission" : "question" });
    if (signal?.aborted || choice === undefined || choice === stop) { stopped = true; break; }
    if (choice === keep && raw?.identity) {
      try {
        await state.keep(raw.identity, decisionSessionReference(raw.command.call), signal);
        kept++;
      } catch {
        failed++;
        ui.notify("Could not save Keep for this package.", "warning");
      }
    } else if (choice === remove && action && executor && proposal) {
      try {
        const result = await executor.execute({ mode: "tui", choice: "remove", proposal, signal });
        if (result.status === "removed") {
          removed++;
          ui.notify(result.warning ?? `Removed ${displayText(candidate.evidence.normalizedName)} (verified absent).`, result.warning ? "warning" : "info");
        } else {
          if (result.status === "unverified") unverified++;
          else failed++;
          ui.notify(displayText(result.reason), "warning");
        }
      } catch {
        unverified++;
        ui.notify("The removal outcome could not be verified.", "warning");
      }
    } else skipped++;
  }
  ui.notify(`${stopped ? "Review stopped" : "Review complete"}: ${removed} removed, ${kept} kept, ${skipped} skipped, ${failed} failed, ${unverified} unverified.`, "info");
}

function keepLabel(id: InstallIdentity): string {
  return `${displayText(id.manager)} ${displayText(id.normalizedName)} | ${displayText(id.scope)}`;
}

export function formatKept(result: DecisionRead): string {
  if (result.status === "blocked") return result.warning;
  const kept = keptIdentities(result.state);
  return kept.length ? [`${kept.length} kept package(s):`, ...kept.map(keepLabel)].join("\n") : "No kept packages.";
}

export async function reviewKept(state: DecisionStore, ui: ReviewUI, signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    const result = await state.read();
    if (result.status !== "ok") { ui.notify(result.warning, "warning"); return; }
    const kept = keptIdentities(result.state);
    if (!kept.length) { ui.notify("No kept packages.", "info"); return; }
    const options = kept.map((id, index) => `${index + 1}. ${keepLabel(id)}`);
    const answer = await ui.select("Kept packages: select an entry to manage it", [done, ...options], { signal });
    if (signal?.aborted || !answer || answer === done) return;
    const identity = kept[options.indexOf(answer)];
    if (!identity) return;
    const choice = await ui.select(`Keep or unkeep ${keepLabel(identity)}?`, ["Keep (no changes)", "Unkeep", done], { signal });
    if (signal?.aborted || !choice || choice === done) return;
    if (choice === "Unkeep") {
      try { await state.unkeep(identity, signal); ui.notify(`Cleared Keep for ${keepLabel(identity)}. Nothing was removed.`, "info"); }
      catch { ui.notify("Could not clear this keep decision.", "warning"); return; }
    }
  }
}
