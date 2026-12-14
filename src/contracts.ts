export interface ShellCall {
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly callId: string;
  readonly cwd: string;
  /** Unix milliseconds at the time of the call. */
  readonly timestamp: number;
  readonly command: string;
  readonly result: {
    readonly isError: boolean;
    /** null if the transcript reports no exit code. */
    readonly exitCode: number | null;
    /** Transient result observations; never persisted in the evidence cache. */
    readonly installs?: { readonly finished: number; readonly brewKeg?: string; readonly npmAdded: boolean; readonly pip?: string; readonly cargo?: string };
    readonly cargoReceipt?: { readonly name: string; readonly version: string; readonly binary: string };
  };
}

export type Uncertainty = "expansion" | "execution" | "scope" | "identity";

export interface ParsedCommand {
  readonly call: ShellCall;
  readonly argv: readonly string[];
  readonly context: {
    readonly cwd: string;
    readonly virtualEnv: string | null;
    readonly sudo: boolean;
    /** Only allowlisted, manager-relevant scope overrides; never the full environment. */
    readonly scopeOverrides: Readonly<Record<string, string>>;
  };
  readonly uncertainty: readonly Uncertainty[];
}

export interface InstallIdentity {
  readonly manager: string;
  /** Adapter-defined, canonical installation scope (e.g. an npm prefix), not the call's cwd. */
  readonly scope: string;
  /** Adapter-normalized name, including any package namespace. */
  readonly normalizedName: string;
}

export interface InstallEvidence {
  readonly command: ParsedCommand;
  readonly manager: string;
  readonly requestedName: string;
  /** Canonical package name, independent of any verified installation scope. */
  readonly normalizedName: string;
  /** Requested specifier or tag, never an observed installation version. */
  readonly requestedVersion?: string;
  /** null if no specific identity can be attributed yet. */
  readonly identity: InstallIdentity | null;
  readonly uncertainty: readonly Uncertainty[];
  readonly manualOnly: boolean;
}

export type FilesystemTargetKind = "file" | "directory";

/** Exact local object identity captured with bigint stat fields encoded as decimal strings. */
export interface FilesystemIdentity {
  readonly kind: FilesystemTargetKind;
  readonly device: string;
  readonly inode: string;
  readonly mode: number;
  readonly uid: number;
  readonly links: string;
  readonly size: string;
  readonly ctimeNs: string;
}

export interface FilesystemRemovalPlan {
  readonly kind: "file";
  /** Canonical, private, manager-dedicated root. Never the target itself. */
  readonly root: string;
  readonly rootIdentity: FilesystemIdentity;
  readonly targets: readonly {
    /** One literal direct child of root, never a glob or traversal. */
    readonly relativePath: string;
    readonly kind: FilesystemTargetKind;
    readonly identity: FilesystemIdentity;
  }[];
}

export interface InstallFingerprint extends InstallIdentity {
  readonly executable: string;
  readonly location: string;
  readonly version: string | null;
  /** A local filesystem observation of this executable and its required helpers. */
  readonly executableStamp?: string;
  /** A local observation used to detect replacement even at the same version. */
  readonly instanceId?: string;
  /** An immutable manager-provided identifier if available (not a timestamp). */
  readonly immutableId?: string;
  /** Present only for a manager-inspected Go binary or Playwright revision. */
  readonly filesystem?: Omit<FilesystemRemovalPlan, "kind">;
}

export interface InstalledInspection {
  readonly status: "installed";
  readonly fingerprint: InstallFingerprint;
  /** Unix milliseconds, or null when the manager cannot establish a time. */
  readonly installedAt: number | null;
}

export type Inspection = InstalledInspection
  | { readonly status: "absent"; readonly identity: InstallIdentity }
  | { readonly status: "unknown"; readonly identity: InstallIdentity; readonly reason: string };

export type RemovalPlan =
  | { readonly kind: "argv"; readonly executable: string; readonly args: readonly string[] }
  | FilesystemRemovalPlan
  | { readonly kind: "manual"; readonly reason: string; readonly displayCommand?: string };

export interface ProbeRequest {
  /** Identifies a read-only operation registered by an adapter, not an executable path. */
  readonly id: string;
  /** Untrusted inputs; the runner validates them against the registered operation. */
  readonly parameters: readonly string[];
  /** Reject known remote or ambiguous contexts rather than probing them. */
  readonly context?: "local" | "remote" | "unknown";
}

export type ProbeResult =
  | { readonly status: "ok"; readonly stdout: string; readonly executable: string; readonly executableStamp?: string }
  | {
      readonly status: "unknown";
      readonly reason: "unavailable" | "denied" | "unsafe" | "timeout" | "cancelled" | "output-limit" | "failed" | "bad-output";
    };

export interface ReadOnlyProbe {
  run(request: ProbeRequest, signal?: AbortSignal): Promise<ProbeResult>;
}

export interface Manager {
  readonly id: string;
  /** Pure: do not resolve executables, expand shell input, or inspect the host here. */
  detect(command: ParsedCommand): readonly InstallEvidence[];
  inspect(identities: readonly InstallIdentity[], probe: ReadOnlyProbe): Promise<readonly Inspection[]>;
  /** Must inspect fresh state; do not return a previously cached inspection. */
  revalidate(expected: InstallFingerprint, probe: ReadOnlyProbe, signal?: AbortSignal): Promise<Inspection>;
  /** Return data only. Only verified installed inspections can reach this method. */
  plan(evidence: InstallEvidence, inspection: InstalledInspection): RemovalPlan;
}

export function sameIdentity(a: InstallIdentity, b: InstallIdentity): boolean {
  return a.manager === b.manager && a.scope === b.scope && a.normalizedName === b.normalizedName;
}

export function sameFingerprint(a: InstallFingerprint, b: InstallFingerprint): boolean {
  return sameIdentity(a, b) && a.executable === b.executable && a.location === b.location
    && a.version === b.version && a.immutableId === b.immutableId
    && a.instanceId === b.instanceId && a.executableStamp === b.executableStamp
    && JSON.stringify(a.filesystem) === JSON.stringify(b.filesystem);
}

export function planRemoval(manager: Pick<Manager, "id" | "plan">, evidence: InstallEvidence, inspection: Inspection): RemovalPlan {
  if (inspection.status !== "installed") {
    return { kind: "manual", reason: inspection.status === "unknown" ? inspection.reason : "Item is absent" };
  }
  if (!evidence.identity || evidence.manager !== manager.id || evidence.identity.manager !== manager.id
    || evidence.identity.normalizedName !== evidence.normalizedName || !sameIdentity(evidence.identity, inspection.fingerprint)) {
    return { kind: "manual", reason: "Installation identity is not verified" };
  }
  if (evidence.manualOnly || evidence.command.context.sudo || evidence.uncertainty.length || evidence.command.uncertainty.length) {
    return { kind: "manual", reason: "Evidence requires manual review" };
  }
  return manager.plan(evidence, inspection);
}
