import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ShellCall } from "../src/contracts.ts";
import { parseShellCall } from "../src/split.ts";

const cwd = "/fixture/project";
const call = (command: string): ShellCall => ({
  command, cwd, sessionId: "fixture", sessionPath: "/fixture/session.jsonl", callId: "call-1", timestamp: 0,
  result: { isError: false, exitCode: null },
});
const parse = (command: string) => parseShellCall(call(command));
const npm = (command: string) => parse(command).filter(({ argv }) => argv[0] === "npm");

test("a leading cd && chain keeps its cwd in a pipeline; a conditional cd does not", () => {
  const [found] = npm("cd /tmp && npm add --global --no-fund @antfu/ni 2>&1 | tail -1");
  assert.equal(found.context.cwd, "/tmp");
  assert.deepEqual(found.uncertainty, ["execution"]);
  const [guarded] = npm("true || cd /tmp && npm i -g x 2>&1 | tail -1");
  assert.equal(guarded.context.cwd, cwd);
  assert.ok(guarded.uncertainty.includes("scope"));
});

test("a trailing PIPESTATUS report is ignored; other trailing expansions stay uncertain", () => {
  const [found] = npm("npm i -g x 2>&1 | tail -1; echo exit=${PIPESTATUS[0]}");
  assert.deepEqual(found.uncertainty, ["execution"]);
  assert.ok(npm('npm i -g x; echo "$HOME"')[0].uncertainty.includes("execution"));
  assert.deepEqual(npm("npm i -g x; echo exit=${PIPESTATUS[0]} $(id)"), []);
});

test("literal argv, cwd, comments, and line continuations in a successful && chain", () => {
  const cases = [
    { source: "cd app && npm i -g a b", cwd: `${cwd}/app`, argv: ["npm", "i", "-g", "a", "b"] },
    { source: "cd 'my app' && # not an installer\n npm i -g a\\ b", cwd: `${cwd}/my app`, argv: ["npm", "i", "-g", "a b"] },
    { source: "n\\\npm i -g a#b # npm i -g ignored", cwd, argv: ["npm", "i", "-g", "a#b"] },
    { source: String.raw`npm i -g 'a; b' "a\qb" "quoted\"name" \$literal`, cwd, argv: ["npm", "i", "-g", "a; b", "a\\qb", 'quoted"name', "$literal"] },
  ];
  for (const { source, cwd: expectedCwd, argv } of cases) {
    const [found] = npm(source);
    assert.deepEqual(found.argv, argv, source);
    assert.equal(found.context.cwd, expectedCwd, source);
    assert.deepEqual(found.uncertainty, [], source);
    assert.equal(found.call.command, source);
  }
  assert.deepEqual(parse(`echo 'npm i -g not-an-install && x | y'`).map(({ argv }) => argv),
    [["echo", "npm i -g not-an-install && x | y"]]);
  assert.deepEqual(npm("# npm i -g ignored"), []);
});

test("non-AND control flow never yields actionable segments, and pipeline links are retained", () => {
  for (const source of [
    "false && npm i -g x; true", "npm i -g x || npm i -g fallback", "false\nnpm i -g after-newline",
    "true; npm i -g x", "printf input | npm i -g x", "exit 0 && npm i -g unreachable",
    "command exit 0 && npm i -g unreachable", "eval 'exit 0' && npm i -g unreachable",
  ]) {
    const found = npm(source);
    assert.ok(found.length && found.every(({ uncertainty }) => uncertainty.includes("execution")), source);
  }
  const [fetch, shell] = parse("curl https://example.invalid/install |\n sh");
  assert.deepEqual([fetch.argv[0], fetch.after, shell.before, shell.argv[0]], ["curl", "|", "|", "sh"]);
  assert.ok(fetch.uncertainty.includes("execution"));
  assert.ok(shell.uncertainty.includes("execution"));
  assert.ok(parseShellCall({ ...call("npm i -g x"), result: { isError: false, exitCode: 1 } })[0].uncertainty.includes("execution"));
});

test("simple nested shell wrappers inherit context without mutating their caller", () => {
  const found = npm(`cd app && sh -c 'bash -c "cd child && npm i -g inner"' && npm i -g outer`);
  assert.deepEqual(found.map(({ shellDepth, context, uncertainty }) => [shellDepth, context.cwd, uncertainty]),
    [[2, `${cwd}/app/child`, []], [0, `${cwd}/app`, []]]);
  assert.deepEqual(npm(`bash -c 'npm i -g apparent' extra`), []);
  assert.deepEqual(npm(`curl https://example.invalid/x | bash -c 'npm i -g apparent'`), []);
  const wrap = (script: string) => `sh -c '${script.replaceAll("'", `'\\''`)}'`;
  const tooDeep = Array.from({ length: 8 }).reduce<string>((script) => wrap(script), "npm i -g too-deep");
  assert.deepEqual(npm(tooDeep), []);
});

test("tracks sudo, scoped env assignments, venv activation, and project-local executables", () => {
  const [scoped, later] = npm(`TOKEN='do not retain' sudo -n -- env SECRET=hidden NPM_CONFIG_PREFIX='/opt/tools here' npm i -g x && npm i -g y`);
  assert.deepEqual(scoped.argv, ["npm", "i", "-g", "x"]);
  assert.deepEqual(scoped.context.scopeOverrides, { NPM_CONFIG_PREFIX: "/opt/tools here" });
  assert.equal(scoped.context.sudo, true);
  assert.equal(later.context.sudo, false);
  assert.deepEqual(later.context.scopeOverrides, {});
  assert.equal(npm("NPM_CONFIG_PREFIX=/opt/tools && npm i -g x")[0].context.scopeOverrides.NPM_CONFIG_PREFIX, "/opt/tools");
  assert.equal(npm("export NPM_CONFIG_PREFIX=/opt/tools && npm i -g x")[0].context.scopeOverrides.NPM_CONFIG_PREFIX, "/opt/tools");
  const [pathOverride] = npm("env PATH=/opaque npm i -g x");
  assert.ok(pathOverride.uncertainty.includes("scope"));
  assert.deepEqual(pathOverride.context.scopeOverrides, {});
  for (const prefix of ["source", "."]) {
    const [, pip] = parse(`${prefix} .venv/bin/activate && pip install x`);
    assert.equal(pip.context.virtualEnv, `${cwd}/.venv`);
    assert.ok(pip.uncertainty.includes("execution"));
  }
  const [local] = parse(".venv/bin/pip install x");
  assert.equal(local.executablePath, `${cwd}/.venv/bin/pip`);
  assert.equal(local.projectLocalExecutable, true);
  assert.equal(parse("../project-x/bin/pip install x")[0].projectLocalExecutable, false);
});

test("expansions are not evaluated and unsupported syntax is bounded and skipped", async (t) => {
  for (const script of ["npm i -g $PACKAGE", 'npm i -g "$PACKAGE"', "npm i -g pkg*", "cd ~/app && npm i -g x"]) {
    assert.ok(npm(script)[0].uncertainty.includes("expansion"), script);
  }
  assert.deepEqual(npm("npm i -g '$PACKAGE'")[0].argv, ["npm", "i", "-g", "$PACKAGE"]);
  for (const script of [
    "if true; then npm i -g x; fi", "cat <<EOF\nnpm i -g x\nEOF", "npm i -g 'unterminated",
    'npm i -g "unterminated', "npm i -g x & npm i -g y", "npm i -g x &&", "npm i -g x > logfile",
    `npm i -g ${"x".repeat(70_000)}`, `npm i -g ${"x ".repeat(2100)}`,
  ]) assert.deepEqual(parse(script), [], script.slice(0, 80));
  const root = await mkdtemp(join(tmpdir(), "pi-leftovers-shell-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = join(root, "not-created");
  assert.deepEqual(parse(`npm i -g $(touch '${marker}')`), []);
  assert.deepEqual(parse(`npm i -g \`touch '${marker}'\``), []);
  await assert.rejects(access(marker), { code: "ENOENT" });
});
