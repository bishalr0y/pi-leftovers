import type { InstallEvidence, InstallFingerprint, Inspection, Manager, ReadOnlyProbe } from "../contracts.ts";
import type { CachedSelector, EvidenceDetector } from "../evidence-cache.ts";
import type { ProbeDefinition, TrustedCommandOptions } from "../probes.ts";
import type { createRemovalExecutor } from "../removal.ts";
import type { DecisionStore } from "../state.ts";

export type CurrentInventory =
  | { readonly status: "ok"; readonly scope: string; readonly inspections: readonly Inspection[] }
  | { readonly status: "unknown"; readonly reason: string };

export type ReviewExecutor = Pick<ReturnType<typeof createRemovalExecutor>, "prepare" | "execute">;

/**
 * One package manager. Register it in src/managers/index.ts; see docs/adding-a-manager.md.
 * Adapters are plain objects with static imports, never loaded from logs or configuration.
 */
export interface ManagerAdapter extends Pick<Manager, "id" | "detect" | "revalidate" | "plan"> {
  /** Bump whenever detect() or isCacheableName() changes; cached extraction is then discarded. */
  readonly detectorVersion: number;
  /** Allow only normalized package names that are safe to cache and pass to probes. */
  isCacheableName(name: string): boolean;
  /** Trusted install roots for this manager on this machine, or undefined when it is not available. */
  runtime(): Promise<TrustedCommandOptions | undefined>;
  /** The adapter's fixed, offline, read-only inventory operations. */
  probeDefinitions(): readonly ProbeDefinition[];
  /** Inspect every name in one batch per scope. Never report absence from failed or partial inventory. */
  inspectCurrent(names: readonly string[], probe: ReadOnlyProbe, signal?: AbortSignal): Promise<CurrentInventory>;
  /** A redacted, recognized-operation excerpt. Never return original shell text. */
  describeSource(evidence: InstallEvidence, selector: CachedSelector): string;
  /** Omit for manual-only managers; review then offers guidance but never Remove. */
  createExecutor?(fingerprint: InstallFingerprint, state: DecisionStore): Promise<ReviewExecutor | undefined>;
}

export function evidenceDetector(adapter: ManagerAdapter): EvidenceDetector {
  return {
    id: adapter.id, version: adapter.detectorVersion,
    detect: (command) => adapter.detect(command), isCacheableName: (name) => adapter.isCacheableName(name),
  };
}
