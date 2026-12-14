import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Screen } from "./modal.ts";
import type { Confidence } from "./confidence.ts";
import { displayText, type LeftoversList } from "./list.ts";

type Candidate = LeftoversList["candidates"][number];

/** Subset of Pi's Theme used to paint the TUI review card. */
export interface ReviewTheme {
  fg(color: "accent" | "success" | "warning" | "error" | "muted" | "dim" | "text" | "toolOutput", text: string): string;
  style(text: string, options: { fg?: "accent" | "success" | "warning" | "error" | "muted" | "dim" | "text"; bold?: boolean; italic?: boolean }): string;
  bold(text: string): string;
  italic(text: string): string;
}

export interface ReviewCard {
  readonly heading: string;
  readonly manager: string;
  readonly spec: string;
  readonly confidence: Confidence;
  readonly confidenceSummary: string;
  readonly scope: string;
  readonly project: string;
  readonly when: string;
  readonly source: string;
  readonly reasons: readonly string[];
  readonly actionKind: "file" | "argv" | "manual" | "none";
  readonly actionIntro: string;
  readonly action?: string;
  readonly hint: string;
  readonly blocked?: string;
  readonly footer?: readonly string[];
}

const confidenceTone: Record<Confidence, "success" | "warning" | "muted" | "dim"> = {
  high: "success",
  medium: "warning",
  unknown: "muted",
  gone: "dim",
  "probably-yours": "warning",
};

const confidenceSummary: Record<Confidence, string> = {
  high: "High — install time is close to the recorded command (not proof of ownership)",
  medium: "Medium — install time is within a day of the recorded command (not proof of ownership)",
  unknown: "Unknown — the current install could not be checked",
  gone: "Gone — not installed now",
  "probably-yours": "Probably yours — the timestamps do not line up; hidden unless you run /leftovers all",
};

export function packageSpec(candidate: Candidate, compact = false): string {
  const version = candidate.inspection?.status === "installed" ? candidate.inspection.fingerprint.version : candidate.evidence.requestedVersion;
  const fullName = displayText(candidate.evidence.normalizedName);
  const name = compact && candidate.evidence.manager === "brew" ? fullName.replace(/^(formula|cask)\//, "") : fullName;
  return version ? `${name}@${displayText(version)}` : compact ? name : `${name} (version unknown)`;
}

function when(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "date unknown";
}

export function buildReviewCard(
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
): ReviewCard {
  const extra = candidate.removal.reasons.filter((reason) => reason !== candidate.reason).map(displayText);
  const kind = action ? actionKind ?? "argv" : manualCommand ? "manual" : "none";
  const actionIntro = kind === "file"
    ? "If you choose Remove, this verified file will be deleted (no shell):"
    : kind === "argv"
      ? "If you choose Remove, this exact command will run (no shell):"
      : kind === "manual"
        ? "This tool will not run a removal. Copy only after you review:"
        : sourceUnavailable
          ? "Manual review only; the recorded command could not be re-read. Re-scan before acting."
          : "Manual review only; verify the install in its current scope before acting.";
  return {
    heading: `Leftovers · ${index} of ${total}`,
    manager: displayText(candidate.evidence.manager),
    spec: packageSpec(candidate),
    confidence: candidate.confidence,
    confidenceSummary: candidate.confidence === "unknown" && candidate.inspection?.status === "installed"
      ? "Unverified — installed now, but attribution is uncertain" : confidenceSummary[candidate.confidence],
    scope: displayText(candidate.identity?.scope ?? "scope unknown"),
    project: displayText(candidate.evidence.source.project ?? "project unknown"),
    when: when(candidate.evidence.source.timestamp),
    source: sourceUnavailable || !source ? "(unavailable or changed)" : source,
    reasons: [displayText(candidate.reason), ...extra],
    actionKind: kind,
    actionIntro,
    action: kind === "argv" || kind === "file" ? action : kind === "manual" ? displayText(manualCommand ?? "") : undefined,
    hint: "Skip leaves it. Keep hides it until you unkeep. Stop ends the review.",
  };
}

/** Plain-text card for tests, print fallbacks, and `ui.select` when custom TUI is unavailable. */
export function formatReviewPrompt(card: ReviewCard): string {
  const actionLines = card.action ? [card.actionIntro, `  ${card.action}`] : [card.actionIntro];
  return [
    `${card.heading} — ${card.manager} ${card.spec}`,
    "",
    `Confidence: ${card.confidenceSummary}`,
    `Installed at: ${card.scope}`,
    `Found in: ${card.project}`,
    `When: ${card.when}`,
    "",
    "What the agent ran:",
    `  ${card.source}`,
    "",
    "Why this rating:",
    ...card.reasons.map((reason) => `  ${reason}`),
    "",
    ...actionLines,
    "",
    card.hint,
  ].join("\n");
}

function wrap(text: string, width: number): string[] {
  return wrapTextWithAnsi(text, Math.max(1, width));
}

export function cardHints(choices: readonly string[], selected: number): { hints: string; danger: boolean } {
  return choices[selected] === "Remove"
    ? { hints: "Enter Remove this package · Esc Back", danger: true }
    : { hints: "↑↓/jk Move · Enter Select · Esc Back", danger: false };
}

/** Keep the decision and the exact effect together. Never shorten a removal command. */
export function paintReviewCard(
  theme: ReviewTheme,
  card: ReviewCard,
  choices: readonly string[],
  selected: number,
  width: number,
): Screen {
  const labelWidth = 12;
  const indent = " ".repeat(labelWidth);
  // A labeled fact; long values wrap under the value column, not under the label.
  const fact = (label: string, value: string, paint: (s: string) => string = (s) => s) => wrap(value, width - labelWidth)
    .map((part, i) => (i ? indent : theme.fg("dim", label.padEnd(labelWidth))) + paint(part));
  const lines = [
    ...wrap(card.spec, width).map((part) => theme.style(part, { fg: "accent", bold: true })),
    "",
    ...fact("Manager", card.manager),
    ...fact("Location", card.scope, (s) => theme.italic(s)),
    ...fact("Installed", `${card.when.slice(0, 10)}  ·  ${card.project}`),
  ];
  if (card.blocked) {
    lines.push(...fact("Status", card.blocked, (s) => theme.fg("warning", s)));
  } else {
    const rating = card.confidenceSummary.split(" — ")[0];
    lines.push(...fact("Confidence", rating, (s) => theme.style(s, { fg: confidenceTone[card.confidence], bold: true })),
      ...wrap(card.reasons[0], width - labelWidth).map((part) => indent + theme.fg("muted", part)));
  }
  lines.push("", theme.fg("dim", "Command Pi ran"),
    ...wrap(card.source, width - 2).map((part, i) => theme.fg("toolOutput", (i ? "  " : "$ ") + part)));
  if (card.action) {
    const title = card.actionKind === "manual" ? "Manual uninstall · run yourself after checking"
      : card.actionKind === "file" ? "Remove deletes this file" : "Remove runs this command";
    lines.push("", theme.style(title, { fg: "warning", bold: true }),
      ...wrap(card.action, width - 2).map((part) => theme.style(`  ${part}`, { fg: "warning", bold: true })));
  }
  // Set the menu apart from the details above it.
  lines.push("", theme.fg("dim", "─".repeat(Math.max(1, width))), theme.fg("dim", "What do you want to do?"));
  const choiceWidth = Math.max(...choices.map((choice) => visibleWidth(choice))) + 4;
  for (const [index, choice] of choices.entries()) {
    const active = selected === index;
    const description = choice === "Skip for now" ? "Leave installed" : choice === "Keep" ? "Hide from future scans"
      : choice === "Remove" ? "Uninstall this package" : "";
    const prefix = active ? "→ " : "  ";
    lines.push(theme.style(prefix + choice, { fg: choice === "Remove" ? "error" : active ? "accent" : "text", bold: active })
      + (description && width >= choiceWidth + description.length + 2
        ? theme.fg("muted", " ".repeat(Math.max(2, choiceWidth - choice.length - 2)) + description) : ""));
  }
  if (card.footer?.length) lines.push("");
  for (const note of card.footer ?? []) lines.push(...wrap(note, width).map((part) => theme.fg("dim", part)));
  return { title: card.heading, body: lines, ...cardHints(choices, selected) };
}
