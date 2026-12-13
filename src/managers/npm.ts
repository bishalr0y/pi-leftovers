import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { displayText } from "../display.ts";
import { createNpmManager } from "../npm-inventory.ts";
import { npmProbeDefinitions } from "../npm-probes.ts";
import { isNpmPackageName } from "../npm-spec.ts";
import { detectNpm } from "../npm.ts";
import type { TrustedCommandOptions } from "../probes.ts";
import { createNpmRemovalExecutor } from "../removal.ts";
import { evidenceDetector, type ManagerAdapter } from "./types.ts";

/** Trust only the npm installed alongside the Node runtime that launched Pi. */
export async function localNpmRuntime(): Promise<TrustedCommandOptions | undefined> {
  try {
    const bin = dirname(await realpath(process.execPath));
    if (basename(bin) === "bin") return { trustedRoots: [dirname(bin)], binDirectories: [bin] };
  } catch { /* Unresolvable or unsupported Node installation. */ }
  return undefined;
}

const manager = createNpmManager();

export const npmAdapter: ManagerAdapter = {
  id: "npm",
  detectorVersion: 1,
  detect: detectNpm,
  isCacheableName: isNpmPackageName,
  revalidate: manager.revalidate,
  plan: manager.plan,
  runtime: localNpmRuntime,
  probeDefinitions: () => npmProbeDefinitions(),
  inspectCurrent: (names, probe, signal) => manager.inspectCurrent(names, probe, signal),
  describeSource(evidence, selector) {
    const version = typeof selector === "object" ? `@${selector.exact}` : selector === "redacted" ? "@<selector redacted>" : "";
    return `${evidence.command.context.sudo ? "sudo " : ""}npm install --global ${displayText(evidence.normalizedName)}${version}`;
  },
  async createExecutor(fingerprint, state) {
    const runtime = await localNpmRuntime();
    return runtime && fingerprint.manager === "npm" ? createNpmRemovalExecutor({ ...runtime, targets: [fingerprint], state }) : undefined;
  },
};

export const npmEvidenceDetector = evidenceDetector(npmAdapter);
