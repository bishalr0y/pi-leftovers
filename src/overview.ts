import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Screen } from "./modal.ts";
import type { ReviewTheme } from "./review-card.ts";

export type OverviewState = "Review removal" | "Manual only" | "Not verified";

export interface OverviewRow {
  readonly package: string;
  readonly manager: string;
  readonly state: OverviewState;
  readonly detail: string;
  readonly scope: string;
  /** Install date from the saved session, YYYY-MM-DD. */
  readonly when?: string;
}

export interface Overview {
  readonly rows: readonly OverviewRow[];
  readonly summary: string;
  readonly notes: readonly string[];
  readonly empty?: string;
  /** The result of the last action, shown in place of the spacer so the layout stays put. */
  readonly flash?: { readonly text: string; readonly tone: "success" | "warning" };
}

/** Short status badges for the list; the focused row explains them in full. */
const badge: Record<OverviewState, { readonly text: string; readonly tone: "success" | "warning" | "muted" }> = {
  "Review removal": { text: "● Ready", tone: "success" },
  "Manual only": { text: "◐ Manual", tone: "warning" },
  "Not verified": { text: "○ Unverified", tone: "muted" },
};

/** Rows shown at once; the list scrolls around the focused row. */
const windowSize = 10;

function cell(value: string, width: number): string {
  if (width <= 0) return "";
  const text = truncateToWidth(value, width, "…");
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export function overviewHints({ rows }: Overview): string {
  return rows.length ? "↑↓/jk Move · Enter Open · Esc Close" : "Enter/Esc Close";
}

/** Selection is zero-based. Neither row count nor detail height depends on focus. */
export function paintOverview(theme: ReviewTheme, overview: Overview, selected: number, width: number): Screen {
  const { rows, summary, notes, empty, flash } = overview;
  const fit = (value: string) => truncateToWidth(value, Math.max(1, width), "…");
  const lines = [theme.fg("muted", fit(summary))];
  if (flash) {
    // Up to two lines, so the reason for a failed removal is readable.
    const wrapped = wrapTextWithAnsi((flash.tone === "success" ? "✓ " : "! ") + flash.text, Math.max(1, width));
    if (wrapped.length > 2) wrapped[1] = truncateToWidth(wrapped.slice(1).join(" "), Math.max(1, width), "…");
    lines.push(...wrapped.slice(0, 2).map((line, i) => theme.style(fit(i ? "  " + line : line), { fg: flash.tone, bold: true })));
  } else lines.push("");
  if (empty) lines.push(theme.style(fit(empty), { bold: true }), "");
  if (rows.length) {
    const active = Math.max(0, Math.min(selected, rows.length - 1));
    const start = Math.max(0, Math.min(active - Math.floor(windowSize / 2), rows.length - windowSize));
    const end = Math.min(start + windowSize, rows.length);
    // Size columns to their content so long package names are not cut while space is free.
    const gap = 2;
    const stateWidth = width >= 40 ? Math.max(...rows.map((row) => visibleWidth(badge[row.state].text))) : 0;
    const dateWidth = width >= 64 && rows.some((row) => row.when) ? 10 : 0;
    const managerWidth = width >= 52 ? Math.max(7, ...rows.map((row) => visibleWidth(row.manager))) : 0;
    const fixed = 2 + [managerWidth, dateWidth, stateWidth].filter(Boolean).reduce((sum, w) => sum + w + gap, 0);
    const nameWidth = Math.max(8, Math.min(width - fixed, Math.max(7, ...rows.map((row) => visibleWidth(row.package)))));
    const columns = (name: string, manager: string, when: string) => cell(name, nameWidth)
      + (managerWidth ? " ".repeat(gap) + cell(manager, managerWidth) : "")
      + (dateWidth ? " ".repeat(gap) + cell(when, dateWidth) : "")
      + (stateWidth ? " ".repeat(gap) : "");
    lines.push(theme.fg("dim", fit("  " + columns("Package", "Manager", "Installed") + (stateWidth ? "Status" : ""))));
    for (let i = start; i < end; i++) {
      const row = rows[i];
      const focused = i === active;
      const text = theme.style((focused ? "› " : "  ") + columns(row.package, row.manager, row.when ?? ""),
        { fg: focused ? "accent" : "text", bold: focused });
      const state = stateWidth ? theme.style(badge[row.state].text, { fg: badge[row.state].tone, bold: focused }) : "";
      lines.push(truncateToWidth(text + state, Math.max(1, width), "…"));
    }
    // Keep the detail block at a fixed offset so the panel never shifts while scrolling.
    for (let i = end - start; i < Math.min(windowSize, rows.length); i++) lines.push("");
    if (rows.length > windowSize) lines.push(theme.fg("dim", fit(`  ${active + 1} of ${rows.length}`)));
    const item = rows[active];
    lines.push(theme.fg("dim", "─".repeat(Math.max(1, width))));
    const meta = `  ${item.manager}${item.scope ? ` · ${item.scope}` : ""}`;
    lines.push(truncateToWidth(theme.style(item.package, { fg: "accent", bold: true }) + theme.fg("muted", meta), Math.max(1, width), "…"));
    // Reserve two lines even for a short explanation.
    const explanation = wrapTextWithAnsi(item.detail, Math.max(1, width));
    lines.push(theme.fg(badge[item.state].tone === "muted" ? "text" : badge[item.state].tone, fit(explanation[0] ?? "")),
      theme.fg("text", fit(explanation.slice(1).join(" "))), "");
  }
  for (const note of notes) lines.push(theme.fg("dim", fit(note)));
  return { title: "Leftovers", body: lines, hints: overviewHints(overview) };
}
