import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatLeftovers, scanLeftovers, type LeftoversList } from "./list.ts";

const usage = "Usage: /leftovers list — list evidence of global installs without removing anything.";
const scanTimeoutMs = 15_000;

type CommandOptions = {
  readonly list?: (options: { readOnly: boolean; signal: AbortSignal }) => Promise<LeftoversList>;
  readonly stderr?: (text: string) => void;
};

export function registerLeftovers(pi: Pick<ExtensionAPI, "registerCommand">, {
  list = scanLeftovers, stderr = (text) => { process.stderr.write(text); },
}: CommandOptions = {}): void {
  let running = false;

  function show(ctx: ExtensionCommandContext, message: string, kind: "info" | "warning" | "error" = "info") {
    switch (ctx.mode) {
      case "tui":
      case "rpc": ctx.ui.notify(message, kind); break;
      case "print":
      case "json": stderr(`${message}\n`); break; // stdout belongs to Pi (including JSONL)
    }
  }

  pi.registerCommand("leftovers", {
    description: "List global install evidence from saved Pi sessions (read-only)",
    async handler(args, ctx) {
      if (args.trim() !== "list") {
        show(ctx, usage);
        return;
      }
      if (running) {
        show(ctx, "A leftovers scan is already running.", "warning");
        return;
      }
      running = true;
      const controller = new AbortController();
      const timeout = AbortSignal.timeout(scanTimeoutMs);
      const parent = ctx.signal;
      const signal = AbortSignal.any([controller.signal, timeout, ...(parent ? [parent] : [])]);
      let unsubscribe: (() => void) | undefined;
      try {
        if (ctx.mode === "tui") {
          unsubscribe = ctx.ui.onTerminalInput((data) => {
            if (data !== "\x1b") return;
            controller.abort();
            return { consume: true };
          });
        }
        signal.throwIfAborted();
        const report = await list({ readOnly: ctx.mode !== "tui", signal });
        signal.throwIfAborted();
        show(ctx, formatLeftovers(report));
      } catch {
        if (signal.aborted) show(ctx, timeout.aborted ? "Leftovers scan timed out." : "Leftovers scan cancelled.", "warning");
        else show(ctx, "Could not scan Pi sessions for leftovers.", "error");
      } finally {
        running = false;
        unsubscribe?.();
      }
    },
  });
}
