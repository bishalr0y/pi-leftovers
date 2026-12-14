import assert from "node:assert/strict";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

export type Widget = { render(width: number): string[]; handleInput(key: string): void };
export const tick = () => new Promise(resolve => setImmediate(resolve));

/** A fake Pi host. It counts overlays, so tests can prove one panel is reused. */
export function host(rows = 12) {
  let widget: Widget | undefined;
  let closed = false;
  let overlays = 0;
  const ui = {
    custom(create: Function, options: { overlay: boolean; overlayOptions: { anchor: string } }) {
      assert.equal(options.overlay, true);
      assert.equal(options.overlayOptions.anchor, "center");
      overlays++;
      closed = false;
      const theme = { fg: (_: string, s: string) => `\x1b[34m${s}\x1b[0m`, style: (s: string) => s, italic: (s: string) => s,
        bold: (s: string) => s, getBgAnsi: () => "\x1b[44m" };
      return new Promise(resolve => {
        widget = create({ terminal: { rows }, requestRender() {} }, theme,
          { matches: (key: string, action: string) => action === "tui.select." + key },
          (result: unknown) => { closed = true; resolve(result); });
      });
    },
  } as unknown as Pick<ExtensionCommandContext["ui"], "custom">;
  return {
    ui,
    get overlays() { return overlays; },
    get closed() { return closed; },
    text(width = 60) { return stripTerminalSequences(widget!.render(width).join("\n")); },
    size(width = 60) { const lines = widget!.render(width); return `${lines.length}x${visibleWidth(lines[0])}`; },
    async press(...keys: string[]) { for (const key of keys) { widget!.render(60); widget!.handleInput(key); await tick(); } },
  };
}

