import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import { reconcile } from "../src/confidence.ts";
import { planRemoval, type InstallEvidence, type Inspection, type ProbeRequest, type ProbeResult, type ReadOnlyProbe } from "../src/contracts.ts";
import {
  createDockerAdapter, detectDocker, dockerRmArgs, parseDockerImages, parseImageRef,
} from "../src/managers/docker.ts";
import { createInventoryProbe } from "../src/probes.ts";
import { parseShellCall } from "../src/split.ts";
import { createDecisionStore } from "../src/state.ts";

const executable = "/fixture/docker/bin/docker";
const executableStamp = "d".repeat(64);
const fixtures = new URL("./fixtures/docker/29.8.2/", import.meta.url);
const imageA = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const digestA = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function evidence(command: string, scope?: string): InstallEvidence[] {
  const call = { command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl", callId: "c",
    timestamp: Date.now() - 60_000, result: { isError: false, exitCode: 0 } };
  return parseShellCall(call).flatMap(detectDocker).map((item) =>
    scope ? { ...item, identity: { manager: "docker", scope, normalizedName: item.normalizedName } } : item);
}

function replies(images: string, containers: string): ReadOnlyProbe & { calls: ProbeRequest[] } {
  const calls: ProbeRequest[] = [];
  return {
    calls,
    async run(request) {
      calls.push(request);
      if (request.id === "docker.images" && request.parameters.length === 0) {
        return { status: "ok", executable, executableStamp, stdout: images };
      }
      if (request.id === "docker.ps" && request.parameters.length === 0) {
        return { status: "ok", executable, executableStamp, stdout: containers };
      }
      return { status: "unknown", reason: "unsafe" };
    },
  };
}

async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-docker-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const listed = await readFile(new URL("images.jsonl", fixtures), "utf8");
const emptyPs = await readFile(new URL("ps-empty.jsonl", fixtures), "utf8");
const inUsePs = await readFile(new URL("ps-in-use.jsonl", fixtures), "utf8");

let conformanceScope = "/fixture/docker.sock";
adapterConformance({
  adapter: createDockerAdapter({ scope: () => ({ scope: conformanceScope, host: `unix://${conformanceScope}` }) }),
  installed: ["fx-a:1.0.0", "fx-b:2.0.0"],
  matching: [
    "docker pull fx-a:1.0.0", "docker image pull --quiet fx-a:1.0.0", "docker pull --platform linux/amd64 fx-b:2.0.0",
    "docker run --rm fx-a:1.0.0", "docker run -it --name demo fx-b:2.0.0 echo hi",
  ],
  rejected: [
    "docker build .", "docker compose pull", "docker rmi fx-a:1.0.0", "docker pull -a fx-a", "docker pull $(id)",
    "echo docker pull fx-a:1.0.0", "docker pull 'a;b'", "docker run --privileged fx-a:1.0.0",
    "docker run --network host fx-a:1.0.0", "docker pull ftp://example.invalid/fx-a",
  ],
  async fixture() {
    return {
      respond: (request): ProbeResult => {
        if (request.id === "docker.images" && request.parameters.length === 0) {
          return { status: "ok", executable, executableStamp, stdout: listed };
        }
        if (request.id === "docker.ps" && request.parameters.length === 0) {
          return { status: "ok", executable, executableStamp, stdout: emptyPs };
        }
        return { status: "unknown", reason: "unsafe" };
      },
    };
  },
});

test("detects tagged pulls; runs, untagged names, remote hosts and sudo stay manual-only or ignored", () => {
  const rows = (command: string) => evidence(command).map(({ normalizedName, requestedName, manualOnly }) =>
    [normalizedName, requestedName, manualOnly]);
  assert.deepEqual(rows("docker pull fx-a:1.0.0"), [["fx-a:1.0.0", "fx-a:1.0.0", false]]);
  assert.deepEqual(rows("docker image pull -q library/alpine:3.20"), [["library/alpine:3.20", "library/alpine:3.20", false]]);
  assert.equal(parseImageRef("FX-A:1.0.0")?.normalizedName, "fx-a:1.0.0");
  assert.equal(parseImageRef("localhost:5000/fx-a:1.0.0"), undefined);
  assert.equal(rows("docker run --rm fx-a:1.0.0")[0]?.[2], true);
  assert.equal(rows("docker pull fx-a")[0]?.[2], true);
  for (const risky of ["sudo docker pull fx-a:1.0.0", "DOCKER_HOST=tcp://example.invalid docker pull fx-a:1.0.0",
    "DOCKER_CONTEXT=remote docker pull fx-a:1.0.0", "false && docker pull fx-a:1.0.0; true"]) {
    assert.equal(rows(risky)[0]?.[2], true, risky);
  }
  for (const ignored of ["docker pull", "docker --context remote pull fx-a:1.0.0", "docker -H tcp://x pull fx-a:1.0.0",
    "docker pull -a fx-a:1.0.0", "docker rmi fx-a:1.0.0"]) {
    assert.deepEqual(rows(ignored), [], ignored);
  }
});

test("recorded inspect output never uses CreatedAt as pull time; confidence stays at most medium", async () => {
  assert.ok(listed.includes("CreatedAt"));
  const parsed = parseDockerImages(listed)!;
  assert.deepEqual(parsed.map(({ repository, tag }) => `${repository}:${tag}`), ["fx-a:1.0.0", "fx-b:2.0.0"]);
  const sock = "/fixture/docker.sock";
  const docker = createDockerAdapter({ scope: () => ({ scope: sock, host: `unix://${sock}` }) });
  const result = await docker.inspectCurrent(["fx-a:1.0.0", "fx-b:2.0.0", "fx-gone:1.0.0"], replies(listed, emptyPs));
  assert.equal(result.status, "ok");
  if (result.status !== "ok") return;
  const [a, b, gone] = result.inspections;
  assert.equal(a.status, "installed");
  assert.equal(b.status, "installed");
  assert.equal(gone.status, "absent");
  if (a.status !== "installed") return;
  assert.equal(a.installedAt, null);
  assert.equal(a.fingerprint.immutableId, imageA);
  const row = reconcile({
    evidence: [evidence("docker pull fx-a:1.0.0", sock)[0]],
    inspections: [a],
    now: () => Date.now(),
  })[0];
  assert.equal(row.confidence, "medium");
  assert.notEqual(row.confidence, "high");
  assert.deepEqual(planRemoval(docker, evidence("docker pull fx-a:1.0.0", sock)[0], a),
    { kind: "argv", executable, args: dockerRmArgs("fx-a:1.0.0") });
  assert.ok(!dockerRmArgs("fx-a:1.0.0").includes("-f"));
  assert.ok(!dockerRmArgs("fx-a:1.0.0").includes("--force"));
  assert.ok(!dockerRmArgs("fx-a:1.0.0").includes("--no-prune"));
  assert.equal(planRemoval(docker, evidence("docker run fx-a:1.0.0", sock)[0], a).kind, "manual");
});

test("digest change, in-use containers, multi-match tags, remote context and a missing daemon are unknown or manual", async () => {
  const sock = "/fixture/docker.sock";
  const docker = createDockerAdapter({ scope: () => ({ scope: sock, host: `unix://${sock}` }) });
  const busy = await docker.inspectCurrent(["fx-a:1.0.0"], replies(listed, inUsePs));
  assert.equal(busy.status, "ok");
  if (busy.status === "ok") {
    const [item] = busy.inspections;
    assert.equal(item.status, "installed");
    if (item.status === "installed") {
      assert.match(item.fingerprint.instanceId!, /\|in-use$/);
      assert.equal(planRemoval(docker, evidence("docker pull fx-a:1.0.0", sock)[0], item).kind, "manual");
    }
  }

  const retagged = listed.replaceAll("fx-b", "fx-a").replaceAll("2.0.0", "1.0.0");
  const clash = await docker.inspectCurrent(["fx-a:1.0.0"], replies(retagged, emptyPs));
  assert.equal(clash.status, "ok");
  if (clash.status === "ok") assert.equal(clash.inspections[0].status, "unknown");

  const changed = listed.replace(digestA, "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
  const before = await docker.inspectCurrent(["fx-a:1.0.0"], replies(listed, emptyPs));
  const after = await docker.inspectCurrent(["fx-a:1.0.0"], replies(changed, emptyPs));
  assert.ok(before.status === "ok" && after.status === "ok");
  if (before.status === "ok" && after.status === "ok" && before.inspections[0].status === "installed") {
    const again = await docker.revalidate(before.inspections[0].fingerprint, replies(changed, emptyPs));
    assert.equal(again.status, "unknown");
    assert.ok(after.inspections[0].status === "installed");
  }

  const remote = await createDockerAdapter({ scope: () => ({ reason: "DOCKER_HOST points at a remote daemon." }) })
    .inspectCurrent(["fx-a:1.0.0"], replies(listed, emptyPs));
  assert.deepEqual(remote, { status: "unknown", reason: "DOCKER_HOST points at a remote daemon." });
  const down = await docker.inspectCurrent(["fx-a:1.0.0"], {
    async run() { return { status: "unknown", reason: "unavailable" }; },
  });
  assert.equal(down.status, "unknown");
});

test("TUI removal runs the pinned fake docker once for one tagged pull; run, in-use, force and remote stay blocked", async (t) => {
  const base = await temp(t);
  const sock = join(base, "docker.sock");
  const log = join(base, "invocation.log");
  const imagesPath = join(base, "images.jsonl");
  const psPath = join(base, "ps.jsonl");
  await writeFile(imagesPath, listed);
  await writeFile(psPath, emptyPs);
  const bin = join(base, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "docker"), `#!/bin/sh
case "$*" in
  "image ls --no-trunc --digests --format {{json .}}") /bin/cat '${imagesPath}'; exit 0;;
  "ps -a --no-trunc --format {{json .}}") /bin/cat '${psPath}'; exit 0;;
  "image rm -- fx-a:1.0.0")
    /usr/bin/printf '%s\\n' "$@" > '${log}'
    /usr/bin/grep -v '"Repository":"fx-a"' '${imagesPath}' > '${imagesPath}.tmp' && /bin/mv '${imagesPath}.tmp' '${imagesPath}'
    exit 0;;
esac
printf 'unexpected %s\\n' "$*" >&2
exit 5
`, { mode: 0o755 });
  const runtime = async () => ({
    trustedRoots: [base], binDirectories: [bin], extraEnv: { DOCKER_HOST: `unix://${sock}` },
  });
  const docker = createDockerAdapter({ scope: () => ({ scope: sock, host: `unix://${sock}` }), runtime });
  const probe = createInventoryProbe({ ...(await runtime()), definitions: docker.probeDefinitions() });
  const result = await docker.inspectCurrent(["fx-a:1.0.0", "fx-b:2.0.0"], probe);
  assert.equal(result.status, "ok", result.status === "unknown" ? result.reason : "");
  if (result.status !== "ok") return;
  const inspection = result.inspections[0] as Extract<Inspection, { status: "installed" }>;
  assert.equal(inspection.status, "installed");
  await mkdir(join(base, "agent"));
  const state = createDecisionStore({ agentDir: join(base, "agent") });
  const executor = await docker.createExecutor!(inspection.fingerprint, state);
  assert.ok(executor);
  for (const command of ["sudo docker pull fx-a:1.0.0", "docker run fx-a:1.0.0", "DOCKER_HOST=tcp://x docker pull fx-a:1.0.0"]) {
    const [item] = evidence(command, sock);
    assert.equal((await executor.prepare({ mode: "tui", evidence: item, inspection })).status, "blocked", command);
  }
  const [item] = evidence("docker pull fx-a:1.0.0", sock);
  assert.equal((await executor.prepare({ mode: "rpc", evidence: item, inspection })).status, "blocked");
  const prepared = await executor.prepare({ mode: "tui", evidence: item, inspection });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") return;
  assert.equal(prepared.proposal.plan.kind, "argv");
  if (prepared.proposal.plan.kind !== "argv") return;
  assert.deepEqual(prepared.proposal.plan.args, dockerRmArgs("fx-a:1.0.0"));
  assert.deepEqual(await executor.execute({ mode: "tui", choice: "remove", proposal: prepared.proposal }),
    { status: "removed", historyRecorded: true });
  assert.deepEqual((await readFile(log, "utf8")).trimEnd().split("\n"), prepared.proposal.plan.args);
  const remaining = parseDockerImages(await readFile(imagesPath, "utf8"))!;
  assert.deepEqual(remaining.map(({ repository }) => repository), ["fx-b"]);
});
