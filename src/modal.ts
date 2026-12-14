import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ReviewTheme } from "./review-card.ts";

type UI = Pick<ExtensionCommandContext["ui"], "custom">;
type Keys = { matches(data: string, action: string): boolean };
/** A screen: the title sits in the top border, key hints in the bottom border. */
export interface Screen {
  readonly title?: string;
  readonly body: string[];
  readonly hints?: string;
  /** Paint the hints as a warning, e.g. when Enter would remove a package. */
  readonly danger?: boolean;
}
export type Paint = (theme: ReviewTheme, selected: number, width: number) => string[] | Screen;
const asScreen = (value: string[] | Screen): Screen => Array.isArray(value) ? { body: value } : value;
const spinner = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const overlay = { overlay: true, overlayOptions: { anchor: "center", width: 96, margin: 1 } } as const;
const innerWidth = (width: number) => Math.max(1, width - 6);
/** One fixed body height for every screen, so Enter never resizes the panel. */
const bodyRows = (rows: number | undefined) => Math.max(4, Math.min(24, (rows ?? 30) - 4));
const pad = (lines: string[], rows: number) => [...lines, ...Array(Math.max(0, rows - lines.length)).fill("")];
// Vim-style motions alongside the configured arrow keys.
const up = (keys: Keys, data: string) => data === "k" || keys.matches(data, "tui.select.up");
const down = (keys: Keys, data: string) => data === "j" || keys.matches(data, "tui.select.down");

/** Text set into a border line: "── left ──────── right ──". */
function borderLine(theme: Theme, width: number, [open, close]: [string, string], left = "", right = "",
  leftStyle?: (s: string) => string, rightStyle?: (s: string) => string): string {
  const border = (s: string) => theme.fg("accent", s);
  const room = Math.max(0, width - 4);
  const r = right ? truncateToWidth(` ${right} `, Math.max(0, Math.floor(room / 2)), "…") : "";
  const l = left ? truncateToWidth(` ${left} `, Math.max(0, room - visibleWidth(r)), "…") : "";
  const fill = Math.max(0, width - 4 - visibleWidth(l) - visibleWidth(r));
  return border(open + "─") + (leftStyle ?? border)(l) + border("─".repeat(fill)) + (rightStyle ?? border)(r) + border("─" + close);
}

/** Pad every row so the conversation cannot show through the panel. */
function frame(theme: Theme, width: number, body: string[], { title = "Leftovers", hints = "", status = "", danger = false, focus = -1 }: {
  title?: string; hints?: string; status?: string; danger?: boolean; focus?: number;
} = {}): string[] {
  const border = (s: string) => theme.fg("accent", s);
  const bgAnsi = (name: "customMessageBg" | "selectedBg" | "toolErrorBg") => { try { return theme.getBgAnsi?.(name) ?? ""; } catch { return ""; } };
  const bg = bgAnsi("customMessageBg");
  // The focused row gets a full-width bar; a destructive choice gets the error tint.
  const bar = (danger && bgAnsi("toolErrorBg")) || bgAnsi("selectedBg");
  const tint = (s: string, ansi: string) => ansi ? ansi + s.replaceAll("\x1b[0m", "\x1b[0m" + ansi) : s;
  const paint = (s: string) => bg ? tint(s, bg) + "\x1b[0m" : s;
  const inner = innerWidth(width);
  const lines = [borderLine(theme, width, ["╭", "╮"], title, "", (s) => theme.style(s, { fg: "accent", bold: true }))];
  for (const [index, line] of body.entries()) {
    const text = truncateToWidth(line, inner, "…");
    const row = " " + text + " ".repeat(Math.max(0, inner - visibleWidth(text)) + 2);
    lines.push(index === focus && bar
      ? paint(border("│")) + tint(" " + row, bar) + "\x1b[0m" + paint(border("│"))
      : border("│") + " " + row + border("│"));
  }
  lines.push(borderLine(theme, width, ["╰", "╯"], hints, status,
    (s) => theme.fg(danger ? "error" : "muted", s), (s) => theme.fg("dim", s)));
  return lines.map((line, i) => i > 0 && i - 1 === focus && bar ? line : paint(truncateToWidth(line, width, "…")));
}

/** One selectable screen. It scrolls inside the fixed panel and never confirms an off-screen Remove. */
class ChoiceView {
  private offset = 0;
  private page = 1;
  private maxOffset = 0;
  private focus = -1;
  // Start at the top of the screen (the package name), not at the default row.
  private follow = false;
  private canConfirm = false;
  rendered = false;
  readonly choices: string[];
  readonly paint: Paint;
  private selected: number;
  readonly resolve: (choice: string | undefined) => void;

  constructor(choices: string[], paint: Paint, selected: number, resolve: (choice: string | undefined) => void) {
    this.choices = choices;
    this.paint = paint;
    this.selected = selected;
    this.resolve = resolve;
  }

  render(theme: Theme, width: number, rows: number): string[] {
    const screen = asScreen(this.paint(theme as ReviewTheme, this.selected, innerWidth(width)));
    const lines = screen.body;
    this.page = rows;
    this.maxOffset = Math.max(0, lines.length - rows);
    this.focus = lines.findIndex(line => /^[→›] /.test(stripTerminalSequences(line)));
    if (this.follow && this.focus >= 0) {
      if (this.focus < this.offset) this.offset = this.focus;
      if (this.focus >= this.offset + rows) this.offset = this.focus - rows + 1;
    }
    this.offset = Math.min(this.offset, this.maxOffset);
    this.follow = false;
    this.canConfirm = this.choices[this.selected] !== "Remove" || (this.focus >= 0 && innerWidth(width) >= 10);
    this.rendered = true;
    const status = this.maxOffset ? `PgUp/PgDn ${this.offset + 1}–${Math.min(lines.length, this.offset + rows)}/${lines.length}` : "";
    const focus = this.focus >= this.offset && this.focus < this.offset + rows ? this.focus - this.offset : -1;
    return frame(theme, width, pad(lines.slice(this.offset, this.offset + rows), rows),
      { title: screen.title, hints: screen.hints, status, danger: screen.danger, focus });
  }

  /** Returns true when the screen changed and needs a render. */
  input(keys: Keys, data: string): boolean {
    if (keys.matches(data, "tui.select.cancel")) { this.resolve(undefined); return false; }
    if (keys.matches(data, "tui.select.confirm")) {
      // Never approve an action that is off-screen or not yet rendered.
      if (this.rendered && this.canConfirm && (this.focus < 0 || (this.focus >= this.offset && this.focus < this.offset + this.page))) {
        this.resolve(this.choices[this.selected]);
        return false;
      }
      this.follow = true;
    } else if (keys.matches(data, "tui.select.pageUp") || keys.matches(data, "tui.select.pageDown")) {
      const delta = Math.max(1, this.page - 1) * (keys.matches(data, "tui.select.pageUp") ? -1 : 1);
      this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
    } else {
      const delta = up(keys, data) ? -1 : down(keys, data) ? 1 : 0;
      if (!delta) return false;
      if (this.choices.length === 1 && this.focus < 0) {
        this.offset = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
      } else {
        this.selected = (this.selected + this.choices.length + delta) % this.choices.length;
        this.follow = true;
      }
    }
    this.rendered = false;
    return true;
  }
}

/**
 * One overlay for a whole /leftovers run. Screens replace each other inside
 * it, so going from the list to a card, removing, and coming back never
 * closes and reopens the panel.
 */
export interface ModalSession {
  readonly closed: boolean;
  choose(choices: string[], paint: Paint, initial?: number): Promise<string | undefined>;
  /** Show a status while work runs. Esc calls cancel when given. */
  busy<T>(message: string, work: () => Promise<T>, cancel?: () => void): Promise<T>;
  close(): void;
}

export function openModal(ui: UI, signal?: AbortSignal): ModalSession {
  let tui: { requestRender(): void; terminal?: { rows: number } } | undefined;
  let theme: Theme | undefined;
  let keys: Keys | undefined;
  let finish: ((value: undefined) => void) | undefined;
  let view: ChoiceView | undefined;
  let status: { message: string; cancel?: () => void; cancelling: boolean; frame: number } | undefined;
  let last: string[] | undefined;
  let closed = false;
  let attach!: () => void;
  const ready = new Promise<void>(resolve => { attach = resolve; });
  const render = () => tui?.requestRender();

  function close() {
    if (closed) return;
    closed = true;
    view?.resolve(undefined);
    view = undefined;
    signal?.removeEventListener("abort", close);
    void ready.then(() => finish?.(undefined));
  }
  signal?.addEventListener("abort", close, { once: true });

  void ui.custom<undefined>((t, th, k, done) => {
    tui = t as typeof tui;
    theme = th;
    keys = k;
    finish = done;
    attach();
    return {
      render(width: number) {
        const rows = bodyRows(tui?.terminal?.rows);
        if (view) return (last = view.render(th, width, rows));
        if (status) {
          const icon = th.fg("accent", spinner[status.frame % spinner.length]);
          return frame(th, width, pad(["", `${icon} ${status.cancelling ? "Cancelling…" : status.message}`], rows),
            { hints: status.cancel && !status.cancelling ? "Esc Cancel" : "Please wait…" });
        }
        // Between screens, keep the last frame instead of flashing an empty panel.
        return last ?? frame(th, width, pad([], rows));
      },
      handleInput(data: string) {
        if (view && keys) { if (view.input(keys, data)) render(); return; }
        if (status?.cancel && !status.cancelling && k.matches(data, "tui.select.cancel")) {
          status.cancelling = true;
          status.cancel();
          render();
        }
      },
      invalidate() { if (view) view.rendered = false; },
    };
  }, { ...overlay, blocked: { kind: "question", message: "Leftovers" } }).then(() => {
    // Closed by the host (for example, Pi shutting down).
    closed = true;
    view?.resolve(undefined);
    view = undefined;
  });

  return {
    get closed() { return closed; },
    async choose(choices, paint, initial = 0) {
      await ready;
      if (closed || !theme) return undefined;
      return new Promise<string | undefined>((resolve) => {
        view = new ChoiceView(choices, paint, Math.max(0, Math.min(initial, choices.length - 1)), (choice) => {
          view = undefined;
          resolve(choice);
        });
        render();
      });
    },
    async busy(message, work, cancel) {
      await ready;
      const current = status = { message, cancel, cancelling: false, frame: 0 };
      render();
      const timer = setInterval(() => { current.frame++; render(); }, 80);
      timer.unref?.();
      try { return await work(); } finally { clearInterval(timer); if (status === current) status = undefined; }
    },
    close,
  };
}

/** A read-only page inside an open session. */
export async function showText(modal: ModalSession, title: string, text: string): Promise<void> {
  await modal.choose(["Close"], (_, __, width) => ({
    title,
    body: text.split("\n").flatMap(line => line ? wrapTextWithAnsi(line, width) : [""]),
    hints: "Enter/Esc Close",
  }));
}

export async function textModal(ui: UI, title: string, text: string, signal?: AbortSignal) {
  if (signal?.aborted) return;
  const modal = openModal(ui, signal);
  try { await showText(modal, title, text); } finally { modal.close(); }
}

export async function scanModal<T>(ui: UI, cancel: () => void, scan: () => Promise<T>): Promise<T> {
  const modal = openModal(ui);
  try { return await modal.busy("Checking saved Pi sessions and installed packages…", scan, cancel); }
  finally { modal.close(); }
}

export async function modalChoice(ui: UI, choices: string[], paint: Paint, initial: number, signal: AbortSignal | undefined,
  _blocked?: { kind: "permission" | "question"; message: string }) {
  const modal = openModal(ui, signal);
  try { return await modal.choose(choices, paint, initial); } finally { modal.close(); }
}
