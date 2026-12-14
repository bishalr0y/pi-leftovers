import { basename } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { planRemoval, sameIdentity, type InstallEvidence, type InstallFingerprint, type InstallIdentity } from "./contracts.ts";
import { projectEvidenceSelector, readEvidenceCall } from "./evidence-cache.ts";
import { displayText, type LeftoversList } from "./list.ts";
import { managerAdapters } from "./managers/index.ts";
import { openModal, showText, type ModalSession, type Paint } from "./modal.ts";
import { confirmInstall } from "./install-results.ts";
import { paintOverview, type Overview } from "./overview.ts";
import type { ManagerAdapter, ReviewExecutor } from "./managers/types.ts";
import type { ApprovedPlan, RemovalProposal } from "./removal.ts";
import { buildReviewCard, formatReviewPrompt, packageSpec, paintReviewCard, type ReviewTheme } from "./review-card.ts";
import { parseShellCall } from "./split.ts";
import { decisionSessionReference, keptIdentities, type DecisionRead, type DecisionStore } from "./state.ts";

export { formatReviewPrompt } from "./review-card.ts";

const skip = "Skip for now";
const stop = "Stop";
const keep = "Keep";
const remove = "Remove";
const done = "Done (no changes)";
const back = "Back to overview";

type Candidate = LeftoversList["candidates"][number];
type ReviewUI = Pick<ExtensionCommandContext["ui"], "select" | "notify"> & Partial<Pick<ExtensionCommandContext["ui"], "custom">>;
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
    const selector = projectEvidenceSelector(evidence.requestedVersion, adapter.id);
    const projected = typeof selector === "object" ? selector.exact : selector;
    const expected = typeof source.selector === "object" ? source.selector.exact : source.selector;
    const flags = [...new Set([...evidence.uncertainty, ...evidence.command.uncertainty])].sort();
    const manual = evidence.manualOnly || projected === "redacted" || Object.keys(evidence.command.context.scopeOverrides).length > 0;
    return evidence.normalizedName === source.normalizedName && projected === expected && manual === source.manualOnly
      && evidence.command.context.sudo === source.sudo && flags.join() === [...source.uncertainty].sort().join();
  });
  if (matching.length !== 1) return undefined;
  if (item.evidence.confirmed) return item.inspection?.status === "installed"
    ? confirmInstall(call, adapter, item.inspection) : undefined;
  return { ...matching[0], identity: item.identity };
}

function hasCustom(ui: ReviewUI): ui is ReviewUI & { custom: NonNullable<ExtensionCommandContext["ui"]["custom"]> } {
  return "custom" in ui && typeof ui.custom === "function";
}

async function promptChoice(
  ui: ReviewUI,
  title: string,
  choices: string[],
  card: ReturnType<typeof buildReviewCard>,
  { signal, blockedKind, session }: { signal?: AbortSignal; blockedKind: "permission" | "question"; session?: ModalSession },
): Promise<string | undefined> {
  return choose(ui, title, choices, (theme, selected, width) => paintReviewCard(theme, card, choices, selected, width), {
    signal, blockedKind, message: card.heading, session,
  });
}

async function choose(
  ui: ReviewUI, title: string, choices: string[], paint: Paint,
  { signal, blockedKind = "question", initial = 0, session }: {
    signal?: AbortSignal; blockedKind?: "permission" | "question"; message: string; initial?: number; session?: ModalSession;
  },
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  if (session) return session.choose(choices, paint, initial);
  if (!hasCustom(ui)) return ui.select(title, choices, { signal, blockedKind });
  // A one-off screen still uses a single floating panel.
  const modal = openModal(ui, signal);
  try { return await modal.choose(choices, paint, initial); } finally { modal.close(); }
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
}: ReviewServices, { all = false, signal, overview = false, savedKeeps, modal }: {
  all?: boolean; signal?: AbortSignal; overview?: boolean; savedKeeps?: number; modal?: ModalSession;
} = {}): Promise<void> {
  // One panel for the whole review: list, card, removal and back again.
  const session = overview && hasCustom(ui) ? modal ?? openModal(ui, signal) : undefined;
  try {
    await runReview(report, ui, { state, registry, read, makeExecutor }, { all, signal, overview, savedKeeps, session });
  } finally {
    if (session && !modal) session.close();
  }
}

async function runReview(report: LeftoversList, ui: ReviewUI, { state, registry, read, makeExecutor }: Required<Omit<ReviewServices, "registry">> & { registry: readonly ManagerAdapter[] },
  { all, signal, overview, savedKeeps, session }: { all: boolean; signal?: AbortSignal; overview: boolean; savedKeeps?: number; session?: ModalSession }): Promise<void> {
  const adapterFor = (id: string) => registry.find((adapter) => adapter.id === id);
  const visible = report.candidates.filter((item) => item.visibility === "visible" && (all || item.confidence !== "probably-yours"));
  const keptCount = savedKeeps ?? report.candidates.filter(({ visibility }) => visibility === "kept").length;
  const gone = report.candidates.filter(({ confidence }) => confidence === "gone");
  const goneCount = gone.length;
  const missing = gone.slice(0, 3).map(({ evidence }) => {
    const name = evidence.manager === "go" ? evidence.normalizedName.split("/").at(-1)! : evidence.normalizedName;
    return `${displayText(name)} (${displayText(evidence.manager)})`;
  });
  const unknownCount = visible.filter(({ confidence }) => confidence === "unknown").length;
  const hiddenCount = report.candidates.filter(({ visibility, confidence }) => visibility === "probably-yours"
    || (!all && visibility === "visible" && confidence === "probably-yours")).length;
  const sessionWarning = report.unstableSessions
    ? `${report.unstableSessions} session(s) could not be fully read; results may be incomplete.` : undefined;
  const eligible = (candidate: Candidate) => candidate.removal.eligible && candidate.inspection?.status === "installed";
  const pending = new Set(visible.keys());
  const summary = (ready: number, manual: number, kept: number) => [
    `Scanned ${report.sessions} saved Pi session(s)`,
    `Ready to review: ${ready} · Manual review only: ${manual} · Kept: ${kept}`,
    `${goneCount} gone · ${hiddenCount} probably yours hidden${hiddenCount ? " (/leftovers all)" : ""}`,
    ...(kept ? ["Manage keeps with /leftovers kept."] : []),
    ...[...report.unavailable].map(([manager, reason]) => `${displayText(manager)} inventory unavailable: ${displayText(reason)}`),
    ...(sessionWarning ? [sessionWarning] : []),
  ];
  const quietNotes = [
    ...(goneCount ? [`Not found now: ${missing.join(", ")}${goneCount > 3 ? ` +${goneCount - 3} more` : ""}`] : []),
    ...(report.unstableSessions ? [`Scan incomplete: couldn’t fully read ${report.unstableSessions} of ${report.sessions} sessions.`] : []),
    ...(report.unavailable.size ? [`Inventory unavailable: ${[...report.unavailable.keys()].map(displayText).join(", ")}.`] : []),
  ];
  if (overview && !pending.size) {
    const scope = "Checks supported install commands recorded by Pi’s built-in bash tool.";
    if (hasCustom(ui)) {
      const screen: Overview = { rows: [], summary: `${report.sessions} sessions scanned · ${goneCount} gone · ${keptCount} kept`,
        empty: report.candidates.length ? "Nothing to review right now." : "No supported installs found.",
        notes: [scope, ...(hiddenCount ? [`${hiddenCount} hidden · /leftovers all to show`] : []),
          ...(keptCount ? ["Manage keeps with /leftovers kept."] : []), ...quietNotes] };
      await choose(ui, "Leftovers", ["Done"], (theme, selected, width) => paintOverview(theme, screen, selected, width),
        { signal, message: "Leftovers scan results", session });
    } else ui.notify(["No installs eligible for removal.", ...summary(0, 0, keptCount), scope].join("\n"), "info");
    return;
  }
  if (!overview) {
    ui.notify(`Scanned ${report.sessions} Pi session(s): ${visible.length} to review (${unknownCount} unknown), ${goneCount} gone, ${keptCount} already kept, ${hiddenCount} probably yours hidden.`, "info");
    if (sessionWarning) ui.notify(sessionWarning, "warning");
  }
  let removed = 0;
  let kept = 0;
  let skipped = 0;
  let failed = 0;
  let unverified = 0;
  let stopped = false;
  const direct = overview && visible.length === 1;
  let lastOpened: number | undefined;
  let lastPosition = 0;
  let flash: Overview["flash"];
  while (pending.size) {
    if (signal?.aborted) { stopped = true; break; }
    let index = pending.values().next().value!;
    if (overview && !direct) {
      // Sorted, so an item put back after a failed removal keeps its place.
      const order = [...pending].sort((a, b) => a - b);
      const ready = order.filter((i) => eligible(visible[i]));
      const manual = order.filter((i) => !eligible(visible[i]));
      const entries = [...ready, ...manual].map((i) => {
        const item = visible[i];
        const name = packageSpec(item, true);
        const manager = displayText(item.evidence.manager);
        const scope = displayText(item.identity?.scope ?? "");
        const installed = item.inspection?.status === "installed";
        const state = eligible(item) ? "Review removal" : installed ? "Manual only" : "Not verified";
        const date = new Date(item.evidence.source.timestamp);
        return {
          index: i, package: name, manager, scope, state,
          when: Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : undefined,
          label: `${i + 1}. ${eligible(item) ? "Ready" : "Manual"} · ${manager} ${name} · ${scope}`,
          detail: eligible(item) ? `Installed with ${manager}. Press Enter to review the uninstall before approving it.`
            : report.unavailable.has(item.evidence.manager) ? `Couldn’t check ${manager}. Leftovers can’t tell if this is installed.`
            : installed && item.evidence.uncertainty.includes("execution")
              ? "Installed, but the saved command doesn’t confirm Pi installed it. Remove is disabled."
              : displayText(item.removal.reasons[0] ?? item.reason),
        } as const;
      });
      const screen: Overview = { rows: entries, flash,
        summary: `${entries.length} found · ${ready.length ? `${ready.length} ready to remove` : "none verified for removal"}${manual.length ? ` · ${manual.length} manual only` : ""}`,
        notes: [...quietNotes, ...(hiddenCount ? [`${hiddenCount} hidden · /leftovers all to show`] : []),
          ...(keptCount + kept ? ["/leftovers kept to manage keeps"] : [])] };
      const title = ["Leftovers · Pick an install to review", ...summary(ready.length, manual.length, keptCount + kept),
        ...(!ready.length ? ["No installs eligible for removal."] : []), "Opening an item does not remove it."].join("\n");
      // Return to the same row; after a removal, the next row takes its place.
      const reopened = entries.findIndex((entry) => entry.index === lastOpened);
      const initial = reopened >= 0 ? reopened : Math.min(lastPosition, entries.length - 1);
      const labels = entries.map(({ label }) => label);
      const answer = hasCustom(ui)
        ? await choose(ui, title, labels, (theme, selected, width) => paintOverview(theme, screen, selected, width),
          { signal, initial, message: "Choose an install to review", session })
        : await ui.select(title, ["Done", ...labels], { signal });
      const selected = entries.find(({ label }) => label === answer);
      if (!selected || signal?.aborted) { stopped = true; break; }
      index = lastOpened = selected.index;
      lastPosition = entries.indexOf(selected);
      flash = undefined;
    }
    const candidate = visible[index];
    let raw: InstallEvidence | undefined;
    const reference = candidate.evidence.source.reference;
    const adapter = adapterFor(candidate.evidence.manager);
    try { raw = resolveEvidence(candidate, await read(reference, signal, { timestamp: candidate.evidence.source.timestamp }), adapter); }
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
    if (!direct) choices.push(overview ? back : stop);
    const card = buildReviewCard(candidate, index + 1, visible.length, {
      source: raw && adapter ? displayText(adapter.describeSource(raw, candidate.evidence.source.selector)) : undefined,
      action, actionKind: proposal?.plan.kind === "file" ? "file" : action ? "argv" : undefined,
      manualCommand, sourceUnavailable: !raw,
    });
    const displayCard = overview ? {
      ...card,
      spec: packageSpec(candidate, true),
      project: raw ? displayText(basename(raw.command.call.cwd)) : "Project unavailable",
      reasons: candidate.evidence.confirmed ? [candidate.evidence.manager === "go"
        ? "The binary’s Go build metadata matches the import path. It was written during this command."
        : "The saved install result matches this package and its installation time."] : card.reasons,
      heading: direct ? "Leftovers" : card.heading,
      hint: direct ? "Skip changes nothing. Esc closes." : "Skip sets this item aside for this scan. Keep hides it until you unkeep. Esc goes back.",
      footer: direct ? quietNotes : [],
      blocked: action ? undefined : !raw ? "The saved command changed or could not be read. Scan again."
        : candidate.evidence.uncertainty.includes("execution") ? "The shell result doesn’t confirm this install. Remove is unavailable."
        : displayText(candidate.removal.reasons[0] ?? (manualPlan?.kind === "manual" ? manualPlan.reason : "Could not verify a safe removal action.")),
    } : card;
    if (signal?.aborted) { stopped = true; break; }
    const choice = await promptChoice(ui, formatReviewPrompt(displayCard), choices, displayCard, {
      signal, blockedKind: action ? "permission" : "question", session,
    });
    if (signal?.aborted) { stopped = true; break; }
    if (overview && (choice === undefined || !choices.includes(choice) || choice === back)) {
      if (direct) return;
      continue;
    }
    if (choice === undefined || choice === stop) { stopped = true; break; }
    pending.delete(index);
    if (choice === keep && raw?.identity) {
      try {
        await state.keep(raw.identity, decisionSessionReference(raw.command.call), signal);
        kept++;
        flash = { text: `Kept ${packageSpec(candidate, true)}. It won’t appear in future scans.`, tone: "success" };
      } catch {
        failed++;
        ui.notify("Could not save Keep for this package.", "warning");
      }
    } else if (choice === remove && action && executor && proposal) {
      const name = packageSpec(candidate, true);
      try {
        const run = () => executor.execute({ mode: "tui", choice: "remove", proposal, signal });
        const result = session ? await session.busy(`Removing ${name}…`, run) : await run();
        if (result.status === "removed") {
          removed++;
          flash = { text: result.warning ?? `Removed ${name}. Verified it’s gone.`, tone: result.warning ? "warning" : "success" };
          if (!session) ui.notify(result.warning ?? `Removed ${displayText(candidate.evidence.normalizedName)} (verified absent).`, result.warning ? "warning" : "info");
        } else {
          if (result.status === "unverified") unverified++;
          else failed++;
          flash = { text: `Not removed: ${name}. ${displayText(result.reason)}`, tone: "warning" };
          if (!session) ui.notify(displayText(result.reason), "warning");
          // It is still installed, so it stays in the list instead of looking removed.
          if (session && !direct) pending.add(index);
        }
      } catch {
        unverified++;
        flash = { text: `Not removed: ${name}. The removal outcome could not be verified.`, tone: "warning" };
        if (!session) ui.notify("The removal outcome could not be verified.", "warning");
        if (session && !direct) pending.add(index);
      }
    } else skipped++;
  }
  // Everything was handled: stay in the panel and show where things ended up.
  if (session && !stopped && !session.closed && (removed || kept || failed || unverified)) {
    const screen: Overview = { rows: [], flash, empty: "Nothing left to review.",
      summary: `${removed} removed · ${kept} kept · ${skipped} skipped${failed + unverified ? ` · ${failed + unverified} need attention` : ""}`,
      notes: quietNotes };
    await session.choose(["Done"], (theme, selected, width) => paintOverview(theme, screen, selected, width));
  }
  if (overview && !(removed || kept || skipped || failed || unverified)) return;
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

function keptChoice(ui: ReviewUI, title: string, choices: string[], signal?: AbortSignal, session?: ModalSession) {
  return choose(ui, title, choices, (theme, selected) => ({
    title: "Leftovers · Kept packages",
    body: [...title.split("\n"), "",
      ...choices.map((choice, i) => theme.style((i === selected ? "› " : "  ") + choice,
        { fg: i === selected ? "accent" : "text", bold: i === selected }))],
    hints: "↑↓/jk Move · Enter Select · Esc Back",
  }), { signal, message: title, session });
}

export async function reviewKept(state: DecisionStore, ui: ReviewUI, signal?: AbortSignal, modal?: ModalSession): Promise<void> {
  const session = hasCustom(ui) ? modal ?? openModal(ui, signal) : undefined;
  try { await keptLoop(state, ui, signal, session); } finally { if (session && !modal) session.close(); }
}

async function keptLoop(state: DecisionStore, ui: ReviewUI, signal: AbortSignal | undefined, session: ModalSession | undefined): Promise<void> {
  let flash = "";
  while (!signal?.aborted) {
    const result = await state.read();
    if (result.status !== "ok") { ui.notify(result.warning, "warning"); return; }
    const kept = keptIdentities(result.state);
    if (!kept.length) {
      if (session) await showText(session, "Leftovers · Kept packages", flash ? `${flash}\n\nNo kept packages left.` : "No kept packages.");
      else ui.notify("No kept packages.", "info");
      return;
    }
    const options = kept.map((id, index) => `${index + 1}. ${keepLabel(id)}`);
    const answer = await keptChoice(ui, flash ? `${flash}\n\nSelect a package to manage it` : "Select a package to manage it", [done, ...options], signal, session);
    if (signal?.aborted || !answer || answer === done) return;
    const identity = kept[options.indexOf(answer)];
    if (!identity) return;
    const choice = await keptChoice(ui, `Keep or unkeep ${keepLabel(identity)}?`, ["Keep (no changes)", "Unkeep", done], signal, session);
    if (signal?.aborted || !choice || choice === done) return;
    if (choice === "Unkeep") {
      try {
        await state.unkeep(identity, signal);
        flash = `Cleared Keep for ${keepLabel(identity)}. Nothing was removed.`;
        if (!session) ui.notify(flash, "info");
      }
      catch { ui.notify("Could not clear this keep decision.", "warning"); return; }
    }
  }
}
