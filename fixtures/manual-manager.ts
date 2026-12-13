// A report-only fake manager used to exercise the registry, review and
// conformance harness without any real tool. It never plans a runnable action.
import type { InstallFingerprint, Inspection, ProbeResult } from "../src/contracts.ts";
import { displayText } from "../src/display.ts";
import type { ManagerAdapter } from "../src/managers/types.ts";

export const fakeScope = "/fixture/fakepm";
const name = /^[a-z][a-z0-9-]{0,63}$/;

function parse(result: ProbeResult): Map<string, string> | undefined {
  if (result.status !== "ok") return undefined;
  const rows = new Map<string, string>();
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const [pkg, version, ...rest] = line.split(" ");
    if (!name.test(pkg ?? "") || !/^\d+\.\d+\.\d+$/.test(version ?? "") || rest.length) return undefined;
    rows.set(pkg, version);
  }
  return rows;
}

function inspection(normalizedName: string, rows: Map<string, string>): Inspection {
  const identity = { manager: "fakepm", scope: fakeScope, normalizedName };
  const version = rows.get(normalizedName);
  if (!version) return { status: "absent", identity };
  const fingerprint: InstallFingerprint = { ...identity, version, executable: `${fakeScope}/bin/fakepm`,
    location: `${fakeScope}/${normalizedName}`, instanceId: `${normalizedName}@${version}` };
  return { status: "installed", fingerprint, installedAt: null };
}

export function createManualManager(overrides: Partial<ManagerAdapter> = {}): ManagerAdapter {
  return {
    id: "fakepm",
    detectorVersion: 1,
    detect(command) {
      const [tool, verb, pkg, ...rest] = command.argv;
      if (tool !== "fakepm" || verb !== "add" || !pkg || rest.length || !name.test(pkg)) return [];
      return [{ manager: "fakepm", command, requestedName: pkg, normalizedName: pkg, identity: null,
        uncertainty: command.uncertainty, manualOnly: true }];
    },
    isCacheableName: (value) => name.test(value),
    runtime: async () => ({ trustedRoots: [fakeScope], binDirectories: [`${fakeScope}/bin`] }),
    // Declared for realism; tests answer it through injected fake probes.
    probeDefinitions: () => [{ id: "fakepm.list", program: "fakepm", offline: true,
      args: (parameters) => parameters.length ? undefined : ["list"], validateOutput: (stdout) => parse({ status: "ok", executable: "", stdout }) !== undefined }],
    async inspectCurrent(names, probe, signal) {
      const rows = parse(await probe.run({ id: "fakepm.list", parameters: [] }, signal));
      if (!rows) return { status: "unknown", reason: "fakepm inventory unavailable" };
      return { status: "ok", scope: fakeScope, inspections: names.map((item) => inspection(item, rows)) };
    },
    async revalidate(expected, probe, signal) {
      const rows = parse(await probe.run({ id: "fakepm.list", parameters: [] }, signal));
      return rows ? inspection(expected.normalizedName, rows) : { status: "unknown", identity: expected, reason: "fakepm inventory unavailable" };
    },
    plan: (_evidence, { fingerprint }) => ({ kind: "manual", reason: "fakepm is report-only.",
      displayCommand: `fakepm remove ${fingerprint.normalizedName}` }),
    describeSource: (evidence) => `fakepm add ${displayText(evidence.normalizedName)}`,
    ...overrides,
  };
}

export const fakeInventory = (installed: Record<string, string>) => (request: { id: string }): ProbeResult =>
  request.id === "fakepm.list"
    ? { status: "ok", executable: `${fakeScope}/bin/fakepm`, stdout: Object.entries(installed).map(([pkg, v]) => `${pkg} ${v}\n`).join("") }
    : { status: "unknown", reason: "unsafe" };
