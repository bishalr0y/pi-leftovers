import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { InstallIdentity } from "./contracts.ts";
import { formatLeftovers, scanLeftovers, type LeftoversList } from "./list.ts";
import { openModal, showText, type ModalSession } from "./modal.ts";
import { managerAdapters } from "./managers/index.ts";
import { formatKept, reviewKept, reviewLeftovers, type ReviewServices } from "./review.ts";
import { createDecisionStore, keptIdentities } from "./state.ts";

const usage = "Usage: /leftovers list (read-only), /leftovers (review), /leftovers all (include probably yours), /leftovers kept (manage keeps).";
const scanTimeoutMs = 15_000;

type CommandOptions = Partial<ReviewServices> & {
  readonly list?: (options: { readOnly: boolean; signal: AbortSignal; kept?: readonly InstallIdentity[]; all?: boolean }) => Promise<LeftoversList>;
  readonly stderr?: (text: string) => void;
};

export function registerLeftovers(pi: Pick<ExtensionAPI, "registerCommand">, {
  registry = managerAdapters, list = (options) => scanLeftovers({ ...options, registry }),
  stderr = (text) => { process.stderr.write(text); }, state = createDecisionStore(), read, makeExecutor,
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
    description: "Review global install evidence from saved Pi sessions",
    async handler(args, ctx) {
      const command = args.trim();
      if (!["", "list", "all", "kept"].includes(command)) {
        show(ctx, usage);
        return;
      }
      if (running) {
        show(ctx, "A leftovers scan or review is already running.", "warning");
        return;
      }
      running = true;
      const controller = new AbortController();
      const timeout = AbortSignal.timeout(scanTimeoutMs);
      const parent = ctx.signal;
      const signal = AbortSignal.any([controller.signal, timeout, ...(parent ? [parent] : [])]);
      let unsubscribe: (() => void) | undefined;
      let scanning = false;
      let statusShown = false;
      let modal: ModalSession | undefined;
      try {
        const floating = ctx.mode === "tui" && "custom" in ctx.ui && typeof ctx.ui.custom === "function";
        // One panel from scan to close; screens replace each other inside it.
        if (floating) modal = openModal(ctx.ui, parent);
        if (command === "kept") {
          if (ctx.mode === "tui") await reviewKept(state, ctx.ui, parent, modal);
          else show(ctx, formatKept(await state.read()));
          return;
        }
        scanning = true;
        if (ctx.mode === "tui" && !floating) {
          statusShown = true;
          ctx.ui.setStatus("pi-leftovers", "Scanning saved Pi sessions… · Esc to cancel");
          unsubscribe = ctx.ui.onTerminalInput((data) => {
            if (data !== "\x1b") return;
            controller.abort();
            return { consume: true };
          });
        }
        const all = command === "all";
        const scan = async () => {
          signal.throwIfAborted();
          const decisions = await state.read();
          signal.throwIfAborted();
          const kept = decisions.status === "ok" ? keptIdentities(decisions.state) : [];
          const report = await list({ readOnly: ctx.mode !== "tui", signal, kept, all });
          signal.throwIfAborted();
          return { decisions, kept, report };
        };
        const { decisions, kept, report } = modal
          ? await modal.busy("Checking saved Pi sessions and installed packages…", scan, () => controller.abort()) : await scan();
        unsubscribe?.();
        unsubscribe = undefined;
        if (statusShown) ctx.ui.setStatus("pi-leftovers", undefined);
        scanning = false;
        if (decisions.status === "blocked") show(ctx, decisions.warning, "warning");
        // Native dialogs handle Escape during review. The scan timeout only
        // applies to extraction/inventory, not to time spent reading a dialog.
        if (ctx.mode === "tui" && command !== "list" && decisions.canReviewDestructively) {
          await reviewLeftovers(report, ctx.ui, { state, registry, read, makeExecutor }, { all, signal: parent, overview: true, savedKeeps: kept.length, modal });
        } else if (modal) {
          await showText(modal, "Leftovers · Read only", formatLeftovers(report));
        } else show(ctx, formatLeftovers(report));
      } catch {
        if (scanning && signal.aborted) show(ctx, timeout.aborted ? "Leftovers scan timed out." : "Leftovers scan cancelled.", "warning");
        else show(ctx, "Could not complete the leftovers command.", "error");
      } finally {
        modal?.close();
        unsubscribe?.();
        if (scanning && statusShown) ctx.ui.setStatus("pi-leftovers", undefined);
        running = false;
      }
    },
  });
}
