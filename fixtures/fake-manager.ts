import {
  sameIdentity, type InstallEvidence, type InstallFingerprint, type InstallIdentity,
  type Inspection, type Manager, type ProbeRequest, type ProbeResult, type ReadOnlyProbe,
} from "../src/contracts.ts";

export function fakeProbe(...responses: ProbeResult[]) {
  const calls: ProbeRequest[] = [];
  const probe: ReadOnlyProbe = {
    async run(request) {
      calls.push(request);
      const response = responses.shift();
      if (!response) throw new Error("Unexpected probe request");
      return response;
    },
  };
  return { probe, calls };
}

export function fakeManager(inventory: readonly InstallFingerprint[], evidence: InstallEvidence): Manager {
  function lookup(identity: InstallIdentity, result: ProbeResult): Inspection {
    if (result.status === "unknown") return { status: "unknown", identity, reason: result.reason };
    const fingerprint = inventory.find((item) => sameIdentity(item, identity));
    return fingerprint ? { status: "installed", fingerprint, installedAt: null } : { status: "absent", identity };
  }

  return {
    id: evidence.manager,
    detect: (command) => command.argv[0] === "fixture-install" ? [{ ...evidence, command }] : [],
    async inspect(identities, probe) {
      const result = await probe.run({ id: "fixture.inventory", parameters: [] });
      return identities.map((identity) => lookup(identity, result));
    },
    async revalidate(expected, probe) {
      const result = await probe.run({ id: "fixture.revalidate", parameters: [expected.scope, expected.normalizedName] });
      return lookup(expected, result);
    },
    plan(_evidence, { fingerprint }) {
      return { kind: "argv", executable: fingerprint.executable, args: ["fixture-remove", fingerprint.normalizedName] };
    },
  };
}
