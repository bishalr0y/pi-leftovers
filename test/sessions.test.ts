import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { discoverSessions, readSession, scanSessions, type SessionDiagnostic } from "../src/sessions.ts";

const isoTime = "2024-12-03T14:00:02.000Z";
const callTime = Date.parse(isoTime);
const cwd = "/fixture/project";
const header = (id: string, version?: number) => ({ type: "session", id, version, cwd, timestamp: isoTime });
const message = (payload: object, entry: object = {}) => ({ type: "message", timestamp: isoTime, ...entry, message: payload });
const bash = (id: string, command = `npm i -g ${id}`) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
const assistant = (...content: unknown[]) => message({ role: "assistant", content }, { id: "agent", parentId: null });
const result = (toolCallId: string, overrides: object = {}) => message({
  role: "toolResult", toolName: "bash", toolCallId, isError: false, content: [{ type: "text", text: "ok" }], ...overrides,
}, { id: `result-${toolCallId}`, parentId: "agent" });
const jsonl = (...records: unknown[]) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

async function temp(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "pi-leftovers-sessions-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("streams all branches and correlates interleaved bash calls without changing fixture bytes or mtime", async (t) => {
  const root = await temp(t);
  const project = join(root, "--fixture-project--");
  await mkdir(project);
  const path = join(project, "current.jsonl");
  const command = "cd app && npm i -g example || echo fallback";
  const valid = jsonl(
    header("current", 3),
    assistant(bash("abandoned", command), bash("later"), bash("missing"), bash("true-error"), bash("stderr"),
      bash("structured-error"), bash("details-error"), bash("conflict"), bash("duplicate-error"), bash("success-zero"),
      bash("wrong-tool"), { ...bash("not-bash"), name: "other" }),
    result("later"), result("not-bash"), result("wrong-tool", { toolName: "other" }),
    result("true-error", { isError: true }),
    result("stderr", { content: [{ type: "text", text: "output\n\nCommand exited with code 2" }] }),
    result("structured-error", { structuredContent: { exit_code: 1 } }),
    result("details-error", { details: { exitCode: 127 } }),
    result("conflict"), result("duplicate-error"), result("duplicate-error", { isError: true }),
    result("success-zero", { structuredContent: { exit_code: 0 } }),
    result("abandoned"),
    { type: "branch_summary", id: "switched", parentId: null, fromId: "result-abandoned" },
    message({ role: "user", content: "🌱".repeat(50_000) }, { id: "new-branch", parentId: "switched" }),
    message({ role: "assistant", timestamp: callTime + 5, content: [bash("abandoned", command), bash("new"), bash("conflict", "other command")] },
      { id: "new-assistant", parentId: "new-branch" }),
    message({ role: "bashExecution", command: "npm i -g user-command", exitCode: 0 }),
    message({ role: "user", content: [bash("pretend")] }), result("pretend"),
    { type: "unknown-future-record", arbitrary: "not diagnostic output" },
    message({ role: "assistant", content: [{ ...bash("invalid"), arguments: { command: 1 } }] }),
  );
  await writeFile(path, `${valid}{bad json}\n${JSON.stringify(result("new"))}\n{"type":"message"`);
  const before = await readFile(path);
  const { mtimeMs } = await stat(path);
  const diagnostics: SessionDiagnostic[] = [];
  const calls = await scanSessions({ root, onDiagnostic: (note) => diagnostics.push(note) });

  assert.deepEqual(calls.map(({ callId }) => callId), ["abandoned", "later", "success-zero", "new"]);
  assert.deepEqual(calls[0], {
    sessionId: "current", sessionPath: await realpath(path),
    callId: "abandoned", command, cwd, timestamp: callTime, result: { isError: false, exitCode: null },
  });
  assert.equal(calls[2].result.exitCode, 0);
  assert.equal(calls[3].timestamp, callTime + 5);
  assert.deepEqual(diagnostics.map(({ code }) => code), ["conflicting-call", "unknown-entry", "malformed", "malformed", "malformed", "incomplete"]);
  assert.ok(diagnostics.slice(0, -1).every(({ line }) => typeof line === "number" && line > 1));
  assert.equal((await stat(path)).mtimeMs, mtimeMs);
  assert.deepEqual(await readFile(path), before);
});

test("supports v1 including absent version and entry IDs, and v2 without migrating either", async (t) => {
  const root = await temp(t);
  for (const [id, version] of [["a", undefined], ["b", 1], ["c", 2]] as const) {
    await writeFile(join(root, `${id}.jsonl`), jsonl(
      header(id, version),
      message({ role: "assistant", content: [bash("same-id")] }),
      message({ role: "toolResult", toolCallId: "same-id", isError: false }),
      message({ role: "hookMessage", content: "legacy extension message" }),
    ).trimEnd());
  }
  const unknown = join(root, "unknown.jsonl");
  await writeFile(unknown, jsonl(header("unknown-version", 4), assistant(bash("ignore")), result("ignore")));
  const diagnostics: SessionDiagnostic[] = [];
  assert.deepEqual((await scanSessions({ root, onDiagnostic: (note) => diagnostics.push(note) }))
    .map(({ sessionId, callId }) => [sessionId, callId]), [["a", "same-id"], ["b", "same-id"], ["c", "same-id"]]);
  assert.deepEqual(diagnostics.map(({ code, line }) => [code, line]), [["invalid-header", 1]]);
});

test("skips outside links and isolates unreadable files", async (t) => {
  const base = await temp(t);
  const root = join(base, "sessions");
  const outside = join(base, "elsewhere");
  await mkdir(root);
  await mkdir(outside);
  const validSession = (id: string) => jsonl(header(id, 3), assistant(bash(id)), result(id));
  await writeFile(join(outside, "secret.jsonl"), validSession("outside"));
  await symlink(outside, join(root, "linked-project"), "dir");
  await symlink(join(outside, "secret.jsonl"), join(root, "linked.jsonl"));
  await symlink(outside, join(base, "linked-root"), "dir");
  await writeFile(join(root, "valid.jsonl"), validSession("valid"));
  await writeFile(join(root, "ignored.txt"), validSession("ignored"));
  const unreadable = join(root, "unreadable.jsonl");
  await writeFile(unreadable, validSession("unreadable"));
  const diagnostics: SessionDiagnostic[] = [];
  const onDiagnostic = (note: SessionDiagnostic) => diagnostics.push(note);
  const checkPermissions = process.getuid?.() !== 0;
  if (checkPermissions) await chmod(unreadable, 0);
  assert.deepEqual((await scanSessions({ root, onDiagnostic })).map(({ sessionId }) => sessionId),
    checkPermissions ? ["valid"] : ["unreadable", "valid"]);
  if (checkPermissions) {
    assert.ok(diagnostics.some(({ path, code }) => path.endsWith("/unreadable.jsonl") && code === "unreadable"));
  }
  assert.equal(diagnostics.filter(({ code }) => code === "unsafe-path").length, 2);
  assert.deepEqual(await scanSessions({ root: join(base, "linked-root"), onDiagnostic }), []);

  const files = [];
  for await (const file of discoverSessions({ root })) files.push(file);
  const vanished = files.find(({ path }) => path.endsWith("/unreadable.jsonl"))!;
  await rm(unreadable);
  assert.deepEqual(await readSession(vanished, onDiagnostic), []);
  assert.equal(diagnostics.at(-1)?.code, "unreadable");
  await symlink(join(outside, "secret.jsonl"), unreadable);
  assert.deepEqual(await readSession(vanished, onDiagnostic), []);
  assert.equal(diagnostics.at(-1)?.code, "unsafe-path");
  const regular = files.find(({ path }) => path.endsWith("/valid.jsonl"))!;
  assert.deepEqual(await readSession({ ...regular, path: join(regular.root, "..", "elsewhere", "secret.jsonl") }, onDiagnostic), []);
  assert.equal(diagnostics.at(-1)?.code, "unsafe-path");
});

test("defaults to the sessions folder under Pi's configured agent dir", async (t) => {
  const agentDir = await temp(t);
  const sessions = join(agentDir, "sessions");
  await mkdir(sessions);
  await writeFile(join(sessions, "default.jsonl"), jsonl(header("default", 3), assistant(bash("default")), result("default")));
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    assert.deepEqual((await scanSessions()).map(({ sessionId }) => sessionId), ["default"]);
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
  }
});
