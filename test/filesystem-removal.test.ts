import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  FilesystemRemovalPlan, InstallEvidence, InstalledInspection, Inspection, Manager, RemovalPlan,
} from "../src/contracts.ts";
import { inspectFilesystemRemovalTarget } from "../src/filesystem-removal.ts";
import { createRemovalExecutor, validateFilesystemPlan, type RemovalExecutor } from "../src/removal.ts";
import { parseShellCall } from "../src/split.ts";
import type { DecisionRead } from "../src/state.ts";

const when = 1_740_000_000_000;
const empty: DecisionRead = { status: "ok", canReviewDestructively: true, state: { version: 1, entries: [] } };

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(t: TestContext, managerId: "go" | "playwright", kind: "file" | "directory") {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-filesystem-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "owned-root");
  const outside = join(base, "outside");
  const leaf = kind === "file" ? "tool" : "chromium-1234";
  await Promise.all([mkdir(root, { mode: 0o700 }), mkdir(outside, { mode: 0o700 })]);
  if (kind === "file") await writeFile(join(root, leaf), "binary", { mode: 0o700 });
  else {
    await mkdir(join(root, leaf, "nested"), { recursive: true });
    await writeFile(join(root, leaf, "browser"), "browser");
    await writeFile(join(root, leaf, "nested", "resource"), "resource");
  }
  const descriptor = await inspectFilesystemRemovalTarget(root, leaf, kind);
  assert.ok(descriptor);
  const normalizedName = managerId === "go" ? "example.com/acme/tool" : "chromium/1234";
  const fingerprint = {
    manager: managerId, scope: root, normalizedName, executable: "/fixture/inventory-tool", location: join(root, leaf),
    version: "1.0.0", instanceId: `${descriptor.target.identity.device}:${descriptor.target.identity.inode}`,
    filesystem: { root, rootIdentity: descriptor.rootIdentity, targets: [descriptor.target] },
  } as const;
  const installed: InstalledInspection = { status: "installed", installedAt: when, fingerprint };
  const identity = { manager: managerId, scope: root, normalizedName };
  const command = parseShellCall({
    sessionId: "fixture", sessionPath: "/fixture/session.jsonl", callId: "call-1", timestamp: when, cwd: "/fixture",
    command: managerId === "go" ? `go install ${normalizedName}@v1.0.0` : "playwright install chromium",
    result: { isError: false, exitCode: 0 },
  })[0];
  const evidence: InstallEvidence = {
    manager: managerId, requestedName: normalizedName, normalizedName, requestedVersion: "1.0.0", identity,
    command, uncertainty: [], manualOnly: false,
  };
  return { base, root, outside, leaf, descriptor, fingerprint, installed, identity, evidence };
}

function filePlan(item: Fixture): FilesystemRemovalPlan {
  return { kind: "file", ...item.fingerprint.filesystem };
}

function executor(item: Fixture, { plan = filePlan(item), beforeFresh }: {
  plan?: RemovalPlan;
  beforeFresh?: () => Promise<void>;
} = {}) {
  let checks = 0;
  const manager: Pick<Manager, "id" | "plan" | "revalidate"> = {
    id: item.fingerprint.manager,
    plan: () => plan,
    async revalidate(): Promise<Inspection> {
      checks++;
      if (checks === 1) {
        await beforeFresh?.();
        return item.installed;
      }
      try {
        await access(item.fingerprint.location);
        return item.installed;
      } catch {
        return { status: "absent", identity: item.identity };
      }
    },
  };
  return createRemovalExecutor({
    targets: [item.fingerprint], manager, validate: validateFilesystemPlan, now: () => when,
    probe: { run: async () => assert.fail("filesystem fixture does not probe") },
    state: { read: async () => empty, recordVerifiedRemoval: async () => {} },
    invoke: async () => assert.fail("filesystem plans must never reach the argv runner"),
  });
}

async function prepare(item: Fixture, options?: Parameters<typeof executor>[1]) {
  const removal = executor(item, options);
  const prepared = await removal.prepare({ mode: "tui", evidence: item.evidence, inspection: item.installed });
  assert.equal(prepared.status, "ready");
  if (prepared.status !== "ready") throw new Error("unreachable");
  return { removal, proposal: prepared.proposal };
}

test("removes one verified Go binary without touching sibling or outside sentinels", async (t) => {
  const item = await fixture(t, "go", "file");
  const sibling = join(item.root, `${item.leaf}-backup`);
  const sentinel = join(item.outside, "sentinel");
  await Promise.all([writeFile(sibling, "keep"), writeFile(sentinel, "keep")]);
  const { removal, proposal } = await prepare(item);
  assert.deepEqual(await removal.execute({ mode: "tui", choice: "remove", proposal }), { status: "removed", historyRecorded: true });
  await assert.rejects(access(join(item.root, item.leaf)), { code: "ENOENT" });
  assert.equal(await readFile(sibling, "utf8"), "keep");
  assert.equal(await readFile(sentinel, "utf8"), "keep");
});

test("removes one isolated Playwright revision without clearing its cache root", async (t) => {
  const item = await fixture(t, "playwright", "directory");
  const sibling = join(item.root, "firefox-999");
  const sentinel = join(item.outside, "sentinel");
  await mkdir(sibling);
  await Promise.all([writeFile(join(sibling, "browser"), "keep"), writeFile(sentinel, "keep")]);
  const { removal, proposal } = await prepare(item);
  assert.deepEqual(await removal.execute({ mode: "tui", choice: "remove", proposal }), { status: "removed", historyRecorded: true });
  await assert.rejects(access(join(item.root, item.leaf)), { code: "ENOENT" });
  assert.equal(await readFile(join(sibling, "browser"), "utf8"), "keep");
  assert.equal(await readFile(sentinel, "utf8"), "keep");
});

test("filesystem removal requires one explicit TUI decision", async (t) => {
  const item = await fixture(t, "go", "file");
  for (const choice of ["skip", "keep", "stop", undefined] as const) {
    const { removal, proposal } = await prepare(item);
    assert.equal((await removal.execute({ mode: "tui", choice, proposal })).status, "blocked");
    assert.equal(await readFile(join(item.root, item.leaf), "utf8"), "binary");
  }
  const { removal, proposal } = await prepare(item);
  assert.equal((await removal.execute({ mode: "rpc", choice: "remove", proposal })).status, "blocked");
  assert.equal(await readFile(join(item.root, item.leaf), "utf8"), "binary");
});

test("rejects root, traversal, globs, out-of-root locations, wrong types and multi-target plans", async (t) => {
  const item = await fixture(t, "go", "file");
  const original = filePlan(item);
  const cases: Array<{ plan: FilesystemRemovalPlan; location?: string }> = [
    { plan: { ...original, targets: [{ ...original.targets[0], relativePath: "." }] } },
    { plan: { ...original, targets: [{ ...original.targets[0], relativePath: "../tool" }] } },
    { plan: { ...original, targets: [{ ...original.targets[0], relativePath: "tool*" }] } },
    { plan: { ...original, targets: [{ ...original.targets[0], kind: "directory" }] } },
    { plan: { ...original, targets: [...original.targets, original.targets[0]] } },
    { plan: original, location: join(item.outside, item.leaf) },
  ];
  for (const value of cases) {
    const inspection: InstalledInspection = {
      ...item.installed,
      fingerprint: { ...item.fingerprint, location: value.location ?? item.fingerprint.location,
        filesystem: { root: value.plan.root, rootIdentity: value.plan.rootIdentity, targets: value.plan.targets } },
    };
    const removal: RemovalExecutor<FilesystemRemovalPlan> = createRemovalExecutor({
      targets: [inspection.fingerprint], manager: { id: "go", plan: () => value.plan, revalidate: async () => inspection },
      validate: validateFilesystemPlan, now: () => when, probe: { run: async () => assert.fail() },
      state: { read: async () => empty, recordVerifiedRemoval: async () => {} }, invoke: async () => assert.fail(),
    });
    assert.equal((await removal.prepare({ mode: "tui", evidence: item.evidence, inspection })).status, "blocked");
  }
  assert.equal(await readFile(join(item.root, item.leaf), "utf8"), "binary");
});

test("blocks swapped inodes, leaf symlinks, replaced roots and parent symlinks", async (t) => {
  for (const attack of ["swap", "leaf-link", "replace-root", "parent-link"] as const) {
    const item = await fixture(t, "go", "file");
    const target = join(item.root, item.leaf);
    const saved = join(item.base, `${attack}-saved`);
    const sentinel = join(item.outside, `${attack}-sentinel`);
    await writeFile(sentinel, "outside");
    const { removal, proposal } = await prepare(item, { beforeFresh: async () => {
      if (attack === "swap") {
        await rename(target, saved);
        await writeFile(target, "replacement", { mode: 0o700 });
      } else if (attack === "leaf-link") {
        await rename(target, saved);
        await symlink(sentinel, target);
      } else {
        await rename(item.root, saved);
        if (attack === "replace-root") {
          await mkdir(item.root, { mode: 0o700 });
          await writeFile(target, "replacement", { mode: 0o700 });
        } else await symlink(item.outside, item.root, "dir");
      }
    } });
    assert.notEqual((await removal.execute({ mode: "tui", choice: "remove", proposal })).status, "removed", attack);
    assert.equal(await readFile(sentinel, "utf8"), "outside");
    if (attack === "swap" || attack === "replace-root") assert.equal(await readFile(target, "utf8"), "replacement");
  }
});

test("fails closed for unsafe roots and symlinks inside a revision", async (t) => {
  const item = await fixture(t, "playwright", "directory");
  const sentinel = join(item.outside, "sentinel");
  await writeFile(sentinel, "outside");
  const linked = join(item.root, item.leaf, "nested", "linked");
  const first = await prepare(item, { beforeFresh: async () => symlink(sentinel, linked) });
  assert.equal((await first.removal.execute({ mode: "tui", choice: "remove", proposal: first.proposal })).status, "failed");
  assert.equal(await readFile(sentinel, "utf8"), "outside");
  await rm(linked);
  const second = await prepare(item, { beforeFresh: async () => chmod(item.root, 0o777) });
  assert.equal((await second.removal.execute({ mode: "tui", choice: "remove", proposal: second.proposal })).status, "failed");
  assert.equal(await readFile(sentinel, "utf8"), "outside");
});
