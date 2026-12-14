import { dirname, join } from "node:path";
import { reconcile } from "./confidence.ts";
import {
  planRemoval, sameFingerprint, sameIdentity, type FilesystemRemovalPlan, type InstalledInspection, type InstallEvidence,
  type InstallFingerprint, type Inspection, type Manager, type ProbeResult, type ReadOnlyProbe, type RemovalPlan, type ShellCall,
} from "./contracts.ts";
import {
  removeVerifiedFilesystemTarget, sameFilesystemPlan, validFilesystemPlanShape, type FilesystemRemovalResult,
} from "./filesystem-removal.ts";
import { readEvidenceCall, type EvidenceReference } from "./evidence-cache.ts";
import { evidenceCommand } from "./split.ts";
import { createNpmManager } from "./npm-inventory.ts";
import { isNpmLocalPath, npmOfflineFlags, npmProbeDefinitions } from "./npm-probes.ts";
import { isNpmPackageName } from "./npm-spec.ts";
import { createInventoryProbe, createTrustedCommandRunner, type TrustedCommandOptions } from "./probes.ts";
import { decisionSessionReference, keptIdentities, type DecisionStore } from "./state.ts";

type Mode = "tui" | "rpc" | "print" | "json";
type ArgvPlan = Extract<RemovalPlan, { kind: "argv" }>;
export type ApprovedPlan = ArgvPlan | FilesystemRemovalPlan;
type Target = Pick<InstallFingerprint, "scope" | "executable">;
type State = Pick<DecisionStore, "read" | "recordVerifiedRemoval">;

export interface RemovalProposal<Plan extends ApprovedPlan = ArgvPlan> {
  readonly fingerprint: InstallFingerprint;
  readonly plan: Plan;
}

type ArgvProposal = RemovalProposal<ArgvPlan>;

export interface RemovalReview {
  readonly mode: Mode;
  readonly evidence: InstallEvidence;
  readonly inspection: Inspection;
  readonly all?: boolean;
  readonly reference?: EvidenceReference;
}

export type RemovalPreparation<Plan extends ApprovedPlan = ArgvPlan> = { readonly status: "ready"; readonly proposal: RemovalProposal<Plan> }
  | { readonly status: "blocked"; readonly reason: string };
export type RemovalOutcome =
  | { readonly status: "blocked" | "failed" | "unverified"; readonly reason: string }
  | { readonly status: "removed"; readonly historyRecorded: boolean; readonly warning?: string };

export interface RemovalExecutor<Plan extends ApprovedPlan = ArgvPlan> {
  prepare(review: RemovalReview): Promise<RemovalPreparation<Plan>>;
  execute(options: {
    readonly mode: Mode;
    readonly proposal: RemovalProposal<Plan>;
    readonly choice: "remove" | "keep" | "skip" | "stop" | undefined;
    readonly signal?: AbortSignal;
  }): Promise<RemovalOutcome>;
}

type Invoke = (proposal: ArgvProposal, signal?: AbortSignal) => Promise<ProbeResult>;
/** Manager-specific allowlist for the exact reviewed action; `approved` maps each scope to its pinned inventory executable. */
export type PlanValidator<Plan extends ApprovedPlan = ArgvPlan> =
  (plan: RemovalPlan, fingerprint: InstallFingerprint, approved: ReadonlyMap<string, string>) => plan is Plan;

export const validateNpmPlan: PlanValidator = (plan, fingerprint, approved): plan is ArgvPlan => {
  const { scope, normalizedName, executable, location, executableStamp, instanceId } = fingerprint;
  return fingerprint.manager === "npm" && isNpmPackageName(normalizedName) && approved.get(scope) === executable
    && /^[a-f0-9]{64}$/.test(executableStamp ?? "") && Boolean(instanceId)
    && location === join(scope, "lib", "node_modules", normalizedName)
    && plan.kind === "argv" && plan.executable === executable
    && exactArgv(plan.args, [...npmOfflineFlags, `--prefix=${scope}`, "uninstall", "--", normalizedName]);
};

/** Shared allowlist for the only manager-owned path shapes supported by the central executor. */
export const validateFilesystemPlan: PlanValidator<FilesystemRemovalPlan> = (plan, fingerprint, approved): plan is FilesystemRemovalPlan => {
  if (plan.kind !== "file" || !validFilesystemPlanShape(plan) || approved.get(fingerprint.scope) !== fingerprint.executable
    || fingerprint.scope !== plan.root || fingerprint.filesystem === undefined) return false;
  const expected: FilesystemRemovalPlan = { kind: "file", ...fingerprint.filesystem };
  if (!sameFilesystemPlan(plan, expected) || plan.targets.length !== 1) return false;
  const [target] = plan.targets;
  return fingerprint.location === join(plan.root, target.relativePath) && dirname(fingerprint.location) === plan.root
    && ((fingerprint.manager === "go" && target.kind === "file")
      || (fingerprint.manager === "playwright" && target.kind === "directory"));
};

type Pending = { readonly evidence: InstallEvidence; readonly before: InstalledInspection; readonly all: boolean; readonly reference?: EvidenceReference };

function exactArgv(a: readonly string[], b: readonly string[]): boolean {
  return Array.isArray(a) && a.length === b.length && b.every((arg, index) => arg === a[index]);
}

function matchesSource(a: ShellCall, b: ShellCall): boolean {
  return a.sessionPath === b.sessionPath && a.sessionId === b.sessionId && a.callId === b.callId && a.timestamp === b.timestamp
    && JSON.stringify(a.result.installs) === JSON.stringify(b.result.installs)
    && JSON.stringify(a.result.cargoReceipt) === JSON.stringify(b.result.cargoReceipt)
    && evidenceCommand(a.command) === evidenceCommand(b.command) && a.cwd === b.cwd && a.result.exitCode === b.result.exitCode && a.result.isError === b.result.isError;
}

const blocked = (reason: string) => ({ status: "blocked" as const, reason });

/** Consent and validation boundary. Invoke and inventory dependencies are trusted application code, never transcript data. */
export function createRemovalExecutor<Plan extends ApprovedPlan = ArgvPlan>({ targets, state, probe, invoke, manager = createNpmManager(), validate = validateNpmPlan as PlanValidator<Plan>, now }: {
  readonly targets: readonly Target[];
  readonly state: State;
  readonly probe: ReadOnlyProbe;
  readonly invoke: Invoke;
  readonly manager?: Pick<Manager, "id" | "plan" | "revalidate">;
  readonly validate?: PlanValidator<Plan>;
  readonly now?: () => number;
}): RemovalExecutor<Plan> {
  const approved = new Map<string, string>();
  for (const { scope, executable } of targets) {
    if (!isNpmLocalPath(scope) || !isNpmLocalPath(executable) || approved.has(scope)) throw new Error("Invalid or ambiguous removal scope");
    approved.set(scope, executable);
  }
  const pending = new WeakMap<RemovalProposal<Plan>, Pending>();
  let running = false;
  const validatePlan = (plan: RemovalPlan, fingerprint: InstallFingerprint): plan is Plan =>
    fingerprint.manager === manager.id && validate(plan, fingerprint, approved);

  async function evaluate(evidence: InstallEvidence, inspection: InstalledInspection, all: boolean): Promise<Plan | undefined> {
    const decisions = await state.read();
    if (decisions.status !== "ok" || !decisions.canReviewDestructively) return undefined;
    const [item] = reconcile({ evidence: [evidence], inspections: [inspection], kept: keptIdentities(decisions.state), all, now });
    if (item.visibility !== "visible" || !item.removal.eligible) return undefined;
    const plan = planRemoval(manager, evidence, inspection);
    return validatePlan(plan, inspection.fingerprint) ? plan : undefined;
  }

  return {
    async prepare({ mode, inspection, evidence, all = false, reference }: RemovalReview): Promise<RemovalPreparation<Plan>> {
      if (mode !== "tui" || inspection.status !== "installed" || inspection.fingerprint.manager !== manager.id) return blocked("This item cannot be removed in the current mode or inventory state.");
      try {
        const original = structuredClone(evidence);
        const before = structuredClone(inspection);
        const source = reference && structuredClone(reference);
        const plan = await evaluate(original, before, all);
        if (!plan) return blocked("Removal eligibility or an approved plan could not be verified.");
        const frozenPlan = (plan.kind === "argv"
          ? Object.freeze({ kind: "argv" as const, executable: plan.executable, args: Object.freeze([...plan.args]) })
          : Object.freeze({
              kind: "file" as const, root: plan.root, rootIdentity: Object.freeze({ ...plan.rootIdentity }),
              targets: Object.freeze(plan.targets.map((target) => Object.freeze({
                relativePath: target.relativePath, kind: target.kind, identity: Object.freeze({ ...target.identity }),
              }))),
            })) as Plan;
        const proposal: RemovalProposal<Plan> = Object.freeze({ fingerprint: Object.freeze(structuredClone(before.fingerprint)), plan: frozenPlan });
        pending.set(proposal, { evidence: original, before, all, reference: source });
        return { status: "ready", proposal };
      } catch {
        return blocked("Could not prepare a verified removal plan.");
      }
    },
    async execute({ mode, proposal, choice, signal }: {
      readonly mode: Mode;
      readonly proposal: RemovalProposal<Plan>;
      readonly choice: "remove" | "keep" | "skip" | "stop" | undefined;
      readonly signal?: AbortSignal;
    }): Promise<RemovalOutcome> {
      const reviewed = pending.get(proposal);
      if (reviewed) pending.delete(proposal); // one decision consumes the proposal, including Skip or Cancel
      if (mode !== "tui" || choice !== "remove" || !reviewed || running || signal?.aborted) {
        return blocked("An unused, explicit TUI Remove decision is required.");
      }
      running = true;
      let invoked = false;
      let succeeded = false;
      try {
        const { before, evidence, all, reference } = reviewed;
        if (reference) {
          const { timestamp, callId } = evidence.command.call;
          const fresh = await readEvidenceCall(reference, signal, { timestamp, callId });
          if (!fresh || !matchesSource(fresh, evidence.command.call)) return blocked("The source session changed or could not be read.");
        }
        signal?.throwIfAborted();
        const current = await manager.revalidate(before.fingerprint, probe, signal);
        if (current.status !== "installed" || !sameFingerprint(before.fingerprint, current.fingerprint)
          || current.installedAt !== before.installedAt) return blocked("The current installation changed or could not be verified.");
        const plan = await evaluate(evidence, current, all);
        const unchanged = plan && plan.kind === proposal.plan.kind && (plan.kind === "argv" && proposal.plan.kind === "argv"
          ? plan.executable === proposal.plan.executable && exactArgv(plan.args, proposal.plan.args)
          : plan.kind === "file" && proposal.plan.kind === "file" && sameFilesystemPlan(plan, proposal.plan));
        if (!unchanged) return blocked("Removal eligibility or the exact reviewed action changed.");
        signal?.throwIfAborted();
        invoked = true;
        const result: ProbeResult | FilesystemRemovalResult = proposal.plan.kind === "file"
          ? await removeVerifiedFilesystemTarget(proposal.plan, signal)
          : await invoke(proposal as ArgvProposal, signal);
        if (result.status !== "ok") return { status: "failed", reason: `${manager.id} removal did not finish successfully (${result.reason}).` };
        succeeded = true;
        if (proposal.plan.kind === "argv") {
          if (!("executable" in result) || result.executable !== proposal.plan.executable
            || result.executableStamp !== proposal.fingerprint.executableStamp) {
            return { status: "unverified", reason: "The invocation did not confirm the reviewed executable." };
          }
        } else if (!("identity" in result) || result.identity.device !== proposal.plan.targets[0]?.identity.device
          || result.identity.inode !== proposal.plan.targets[0]?.identity.inode) {
          return { status: "unverified", reason: "The filesystem removal did not confirm the reviewed target." };
        }
        signal?.throwIfAborted();
        const after = await manager.revalidate(before.fingerprint, probe, signal);
        if (after.status !== "absent" || !sameIdentity(before.fingerprint, after.identity)) {
          return { status: "unverified", reason: `${manager.id} exited successfully, but absence in the original scope could not be verified.` };
        }
        signal?.throwIfAborted();
        try {
          await state.recordVerifiedRemoval({ before, after, exitCode: 0, session: decisionSessionReference(evidence.command.call) }, signal);
          return { status: "removed", historyRecorded: true };
        } catch {
          return { status: "removed", historyRecorded: false, warning: "Removal was verified, but history could not be saved." };
        }
      } catch {
        if (succeeded) return { status: "unverified", reason: `${manager.id} exited successfully, but the final inspection did not complete.` };
        if (invoked) return { status: "failed", reason: "The removal invocation did not complete." };
        return blocked("Removal verification did not complete.");
      } finally {
        running = false;
      }
    },
  };
}

/** Production wiring for the vetted, local npm binary and its pinned Node helper. */
export function createNpmRemovalExecutor(options: TrustedCommandOptions & { readonly targets: readonly Target[]; readonly state: State }) {
  const probe = createInventoryProbe({ ...options, definitions: npmProbeDefinitions(options.targets.map(({ scope }) => scope)) });
  const run = createTrustedCommandRunner(options);
  return createRemovalExecutor({ ...options, probe, async invoke({ plan, fingerprint }, signal) {
    const executableStamp = fingerprint.executableStamp;
    if (!executableStamp) return { status: "unknown", reason: "unsafe" };
    return run({ program: "npm", helpers: ["node"], args: plan.args, expected: { executable: plan.executable, executableStamp } }, signal);
  } });
}
