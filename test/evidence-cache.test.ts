import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readEvidenceCall, scanEvidence } from "../src/evidence-cache.ts";
import { npmEvidenceDetector } from "../src/managers/npm.ts";
import { readSession } from "../src/sessions.ts";

const timestamp = "2025-01-03T00:00:00.000Z";
const jsonl = (...rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const header = (id: string, cwd = "/fixture/project") => ({ type: "session", id, cwd, version: 3, timestamp });
const call = (id: string, command: string) => ({
  type: "message", timestamp, message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] },
});
const result = (id: string, text = "ok") => ({
  type: "message", timestamp, message: { role: "toolResult", toolName: "bash", toolCallId: id, isError: false, content: [{ type: "text", text }] },
});

async function fixture(t: TestContext) {
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "pi-leftovers-cache-")));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const project = join(agentDir, "sessions", "--fixture-project--");
  await mkdir(project, { recursive: true });
  const leftovers = join(agentDir, "leftovers");
  const cache = join(leftovers, "cache");
  const cacheFile = (path: string) => join(cache, `${createHash("sha256").update(path).digest("hex")}.json`);
  return { agentDir, project, leftovers, cache, cacheFile };
}

test("a session still open in Pi can grow; the same call is found again, but rewrites fail", async (t) => {
  const { agentDir, project } = await fixture(t);
  const path = join(project, "open.jsonl");
  await writeFile(path, jsonl(header("open"), call("one", "npm i -g kept"), result("one")));
  const [item] = (await scanEvidence({ detectors: [npmEvidenceDetector], agentDir })).evidence;
  const original = (await readEvidenceCall(item.reference))!;
  const expected = { timestamp: original.timestamp, callId: original.callId };
  // Pi appends while the user keeps working in this session.
  await appendFile(path, jsonl(call("two", "echo later"), result("two")));
  assert.equal(await readEvidenceCall(item.reference), undefined, "without an expected call the old fast path stays strict");
  assert.deepEqual(await readEvidenceCall(item.reference, undefined, expected), original);
  assert.equal(await readEvidenceCall(item.reference, undefined, { ...expected, callId: "other" }), undefined);
  assert.equal(await readEvidenceCall(item.reference, undefined, { ...expected, timestamp: expected.timestamp + 1 }), undefined);
  // Two installs in the same second still resolve by call id / original index.
  await writeFile(path, jsonl(header("open"), call("one", "npm i -g kept"), result("one"),
    call("two", "npm i -g other"), result("two")));
  const both = (await scanEvidence({ detectors: [npmEvidenceDetector], agentDir })).evidence;
  const first = both.find(({ normalizedName }) => normalizedName === "kept")!;
  const second = both.find(({ normalizedName }) => normalizedName === "other")!;
  await appendFile(path, jsonl(call("three", "echo later"), result("three")));
  const firstCall = await readEvidenceCall(first.reference, undefined, { timestamp: expected.timestamp });
  const secondCall = await readEvidenceCall(second.reference, undefined, { timestamp: expected.timestamp });
  assert.equal(firstCall?.command, "npm i -g kept");
  assert.equal(secondCall?.command, "npm i -g other");
  assert.equal((await readEvidenceCall(first.reference, undefined, { timestamp: expected.timestamp, callId: firstCall?.callId }))?.command, "npm i -g kept");
  // A shorter file is a rewrite, not an append.
  await writeFile(path, jsonl(header("open"), call("one", "npm i -g kept")));
  assert.equal(await readEvidenceCall(item.reference, undefined, expected), undefined);
  // A replaced file never resolves to the reviewed call, even if it is longer.
  // Linux may hand the new file the freed inode number; birth time and the
  // caller's command check still tell it apart.
  await rm(path);
  await writeFile(path, jsonl(header("open"), call("one", "npm i -g changed"), result("one"), call("x", "echo pad"), result("x")));
  const replaced = await readEvidenceCall(item.reference, undefined, expected);
  assert.ok(replaced === undefined || replaced.command !== original.command, JSON.stringify(replaced));
});

test("100-session cold/warm scan, append, truncation, deletion, corrupt cache, and detector changes", async (t) => {
  const { agentDir, project, cacheFile } = await fixture(t);
  const paths = Array.from({ length: 100 }, (_, i) => join(project, `${i}.jsonl`));
  await Promise.all(paths.map((path, i) => writeFile(path, jsonl(header(`session-${i}`), call("one", `npm i -g item-${i}`), result("one")))));
  let reads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const read: typeof readSession = async (file, report) => {
    reads++;
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    try { return await readSession(file, report); } finally { inFlight--; }
  };
  const scan = () => scanEvidence({ detectors: [npmEvidenceDetector], agentDir, read });
  const cold = await scan();
  assert.deepEqual([cold.sessions, cold.sessionReads, cold.cacheHits, cold.evidence.length, reads], [100, 100, 0, 100, 100]);
  assert.ok(maxInFlight > 1 && maxInFlight <= 4);

  const start = performance.now();
  const warm = await scan();
  const elapsed = performance.now() - start;
  t.diagnostic(`100 unchanged sessions: ${elapsed.toFixed(1)} ms warm extraction; ${warm.sessionReads} transcript reads (target <1 s)`);
  assert.deepEqual([warm.sessions, warm.sessionReads, warm.cacheHits, reads], [100, 0, 100, 100]);
  assert.deepEqual(warm.evidence, cold.evidence);

  const old = cold.evidence.find(({ normalizedName }) => normalizedName === "item-0")!;
  const reviewed = await readEvidenceCall(old.reference);
  assert.equal(reviewed?.command, "npm i -g item-0");
  await appendFile(paths[0], jsonl(call("two", "npm i -g second"), result("two")));
  const appended = await scan();
  assert.deepEqual([appended.sessionReads, appended.cacheHits, appended.evidence.length, reads], [1, 99, 101, 101]);
  assert.equal(await readEvidenceCall(old.reference), undefined);

  await writeFile(paths[1], `${jsonl(header("session-1"), call("one", "npm i -g item-1"))}{"type":`);
  const truncated = await scan();
  assert.deepEqual([truncated.sessionReads, truncated.cacheHits, truncated.unstableSessions], [1, 99, 1]);
  assert.ok(!truncated.evidence.some(({ normalizedName }) => normalizedName === "item-1"));
  assert.equal((await scan()).sessionReads, 1); // unchanged incomplete files never become cache hits
  await writeFile(paths[1], jsonl(header("repaired"), call("one", "npm i -g repaired"), result("one")));
  assert.equal((await scan()).sessionReads, 1);
  await rm(paths[2]);
  const deleted = await scan();
  assert.deepEqual([deleted.sessions, deleted.sessionReads, deleted.cacheHits], [99, 0, 99]);
  assert.ok(!deleted.evidence.some(({ normalizedName }) => normalizedName === "item-2"));

  await writeFile(cacheFile(paths[3]), "{corrupt");
  const corrupt = await scan();
  assert.deepEqual([corrupt.sessionReads, corrupt.cacheHits], [1, 98]);
  assert.equal((await scan()).sessionReads, 0);

  const version = { ...npmEvidenceDetector, version: npmEvidenceDetector.version + 1 };
  const changed = await scanEvidence({ agentDir, read, detectors: [version] });
  assert.deepEqual([changed.sessionReads, changed.cacheHits], [99, 0]);
  const extra = { ...npmEvidenceDetector, id: "tool", detect: () => [] };
  const added = await scanEvidence({ agentDir, read, detectors: [version, extra] });
  assert.deepEqual([added.sessionReads, added.cacheHits], [99, 0]);
  assert.equal((await scanEvidence({ agentDir, read, detectors: [extra, version] })).sessionReads, 0);
});

test("only private projected evidence is stored, with a reference to hydrate original text", async (t) => {
  const { agentDir, project, leftovers, cache } = await fixture(t);
  await mkdir(leftovers, { mode: 0o700 });
  const state = join(leftovers, "state.json");
  await writeFile(state, "unrelated-decision", { mode: 0o600 });
  const command = "MY_FAKE_TOKEN=private-env-value npm i -g safe@1.2.3 another@private-version-tag";
  const fakeToken = "ghp_123456789012345678901234567890123456";
  const path = join(project, "session-file-secret.jsonl");
  await writeFile(path, jsonl(header("private-session-id", "/cwd/private-cwd-value"),
    call("private-call-id", command), result("private-call-id", "private-raw-tool-output"),
    call("two", `npm i -g ${fakeToken}`), result("two")));

  const { evidence } = await scanEvidence({ detectors: [npmEvidenceDetector], agentDir });
  assert.deepEqual(evidence.map(({ normalizedName, selector, manualOnly }) => [normalizedName, selector, manualOnly]),
    [["safe", { exact: "1.2.3" }, false], ["another", "redacted", true]]);
  assert.equal(evidence[0].project, "--fixture-project--");
  assert.equal((await readEvidenceCall(evidence[0].reference))?.command, command);
  const [filename, ...rest] = await readdir(cache);
  assert.deepEqual(rest, []);
  assert.match(filename, /^[a-f0-9]{64}\.json$/);
  const bytes = await readFile(join(cache, filename), "utf8");
  for (const secret of [
    command, "private-env-value", "private-raw-tool-output", "private-cwd-value", "private-call-id", "private-session-id", "private-version-tag",
    "session-file-secret", "MY_FAKE_TOKEN", "scopeOverrides", fakeToken,
  ]) assert.ok(!bytes.includes(secret), secret);
  assert.equal((await lstat(cache)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(cache, filename))).mode & 0o777, 0o600);
  assert.equal(await readFile(state, "utf8"), "unrelated-decision");
});

test("a changing snapshot is dropped and an unpaired call cannot poison the next scan", async (t) => {
  const { agentDir, project, cache } = await fixture(t);
  const path = join(project, "one.jsonl");
  await writeFile(path, jsonl(header("one"), call("first", "npm i -g first"), result("first")));
  const changed = await scanEvidence({ detectors: [npmEvidenceDetector], agentDir, async read(file, report) {
    const calls = await readSession(file, report);
    await appendFile(path, jsonl(call("second", "npm i -g second")));
    return calls;
  } });
  assert.deepEqual([changed.evidence.length, changed.unstableSessions], [0, 1]);
  assert.deepEqual(await readdir(cache), []);
  const incomplete = await scanEvidence({ detectors: [npmEvidenceDetector], agentDir });
  assert.deepEqual(incomplete.evidence.map(({ normalizedName }) => normalizedName), ["first"]);
  assert.equal(incomplete.unstableSessions, 1);
  assert.deepEqual(await readdir(cache), []);
  await appendFile(path, jsonl(result("second")));
  const completed = await scanEvidence({ detectors: [npmEvidenceDetector], agentDir });
  assert.deepEqual(completed.evidence.map(({ normalizedName }) => normalizedName), ["first", "second"]);
  assert.equal((await scanEvidence({ detectors: [npmEvidenceDetector], agentDir })).sessionReads, 0);
});

test("cache directory and cache-file symlinks never write the target", async (t) => {
  const { agentDir, project, leftovers, cache, cacheFile } = await fixture(t);
  const path = join(project, "one.jsonl");
  const outside = join(agentDir, "outside");
  await writeFile(path, jsonl(header("one"), call("first", "npm i -g first"), result("first")));
  await mkdir(outside);
  const sentinel = join(outside, "sentinel");
  await writeFile(sentinel, "unchanged");
  await mkdir(leftovers, { mode: 0o700 });
  await symlink(outside, cache, "dir");
  assert.equal((await scanEvidence({ detectors: [npmEvidenceDetector], agentDir })).evidence.length, 1);
  assert.deepEqual(await readdir(outside), ["sentinel"]);
  await rm(cache);
  await mkdir(cache, { mode: 0o700 });
  await symlink(sentinel, cacheFile(path));
  assert.equal((await scanEvidence({ detectors: [npmEvidenceDetector], agentDir })).sessionReads, 1);
  assert.equal((await lstat(cacheFile(path))).isFile(), true);
  assert.equal(await readFile(sentinel, "utf8"), "unchanged");
});
