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

function packageSpec(candidate: Candidate): string {
  const version = candidate.inspection?.status === "installed" ? candidate.inspection.fingerprint.version : candidate.evidence.requestedVersion;
  const name = displayText(candidate.evidence.normalizedName);
  return version ? `${name}@${displayText(version)}` : `${name} (version unknown)`;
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
    heading: `Leftovers ${index} of ${total}`,
    manager: displayText(candidate.evidence.manager),
    spec: packageSpec(candidate),
    confidence: candidate.confidence,
    confidenceSummary: confidenceSummary[candidate.confidence],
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
  const max = Math.max(16, width);
  if (visibleLength(text) <= max) return [text];
  const lines: string[] = [];
  let rest = text;
  while (visibleLength(rest) > max) {
    const slice = rest.slice(0, max);
    const cut = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("/"));
    const at = cut >= max / 3 ? cut : max;
    lines.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) lines.push(rest);
  return lines;
}

function visibleLength(text: string): number {
  return [...text].length;
}

function field(theme: ReviewTheme, width: number, label: string, value: string, valueStyle: (text: string) => string): string[] {
  const prefix = `${label.padEnd(12)} `;
  const [first, ...rest] = wrap(value, width - prefix.length);
  return [
    `${theme.fg("muted", prefix)}${valueStyle(first ?? "")}`,
    ...rest.map((line) => `${" ".repeat(prefix.length)}${valueStyle(line)}`),
  ];
}

function block(theme: ReviewTheme, width: number, title: string, body: string, paint: (text: string) => string): string[] {
  return [
    theme.style(title, { bold: true }),
    ...wrap(body, width - 2).map((line) => paint(`  ${line}`)),
  ];
}

/** Themed TUI lines: labels muted, package/action emphasized, confidence colored. */
export function paintReviewCard(
  theme: ReviewTheme,
  card: ReviewCard,
  choices: readonly string[],
  selected: number,
  width: number,
): string[] {
  const tone = confidenceTone[card.confidence];
  const actionPaint = card.actionKind === "argv" || card.actionKind === "file"
    ? (text: string) => theme.style(text, { fg: "warning", bold: true })
    : card.actionKind === "manual"
      ? (text: string) => theme.style(text, { fg: "warning", italic: true })
      : (text: string) => theme.italic(theme.fg("muted", text));
  const lines = [
    theme.fg("dim", card.heading),
    theme.style(`${card.manager} ${card.spec}`, { fg: "accent", bold: true }),
    "",
    ...field(theme, width, "Confidence", card.confidenceSummary, (text) => theme.style(text, { fg: tone, bold: true })),
    ...field(theme, width, "Installed", card.scope, (text) => theme.italic(text)),
    ...field(theme, width, "Found in", card.project, (text) => theme.fg("text", text)),
    ...field(theme, width, "When", card.when, (text) => theme.fg("dim", text)),
    "",
    ...block(theme, width, "What the agent ran", card.source, (text) => theme.fg("toolOutput", text)),
    "",
    ...block(theme, width, "Why this rating", card.reasons.join(" "), (text) => theme.style(text, { fg: "muted", italic: true })),
    "",
    theme.style(card.actionIntro, { fg: card.action ? "warning" : "muted", bold: Boolean(card.action) }),
    ...(card.action ? wrap(card.action, width - 2).map((line) => actionPaint(`  ${line}`)) : []),
    "",
    theme.fg("dim", card.hint),
    "",
    ...choices.map((choice, index) => {
      const selectedRow = index === selected;
      const remove = choice === "Remove";
      if (selectedRow) {
        return theme.style(`→ ${choice}`, { fg: remove ? "error" : "accent", bold: true });
      }
      return `${theme.fg("dim", "  ")}${remove ? theme.style(choice, { fg: "error" }) : theme.fg("text", choice)}`;
    }),
  ];
  return lines;
}
