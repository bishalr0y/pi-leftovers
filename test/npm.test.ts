import assert from "node:assert/strict";
import { test } from "node:test";
import type { ShellCall } from "../src/contracts.ts";
import { detectNpm } from "../src/npm.ts";
import { parseShellCall } from "../src/split.ts";

function call(command: string): ShellCall {
  return {
    command, cwd: "/fixture/project", sessionId: "fixture", sessionPath: "/fixture/session.jsonl", callId: "npm-call",
    timestamp: 0, result: { isError: false, exitCode: null },
  };
}
const detect = (source: string) => parseShellCall(call(source)).flatMap(detectNpm);

test("detects multiple explicit global registry specs without inferring scope or installed version", () => {
  const cases: [string, [string, string | undefined][]][] = [
    ["npm i -g a b @scope/pkg@1.2.3", [["a", undefined], ["b", undefined], ["@scope/pkg", "1.2.3"]]],
    ["npm --global i pkg@next", [["pkg", "next"]]],
    ["npm add @scope/pkg --global", [["@scope/pkg", undefined]]],
    ["cd app && npm --global=true install -- @scope/x@v1.2.3", [["@scope/x", "v1.2.3"]]],
    ["npm --global true install --no-audit 'pkg@>=1 <2'", [["pkg", ">=1 <2"]]],
    ["npm -g i -- false", [["false", undefined]]],
    ["env UNRELATED=private npm i -g @scope/pkg@beta-1", [["@scope/pkg", "beta-1"]]],
    ["'npm' install --ignore-scripts -g 'a@1.2.3-beta.1+build.2'", [["a", "1.2.3-beta.1+build.2"]]],
  ];
  for (const [source, expected] of cases) {
    const evidence = detect(source);
    assert.deepEqual(evidence.map(({ normalizedName, requestedVersion }) => [normalizedName, requestedVersion]), expected, source);
    assert.ok(evidence.every(({ requestedName, normalizedName }) => requestedName === normalizedName), source);
    assert.ok(evidence.every(({ manager, identity, manualOnly }) => manager === "npm" && identity === null && !manualOnly), source);
    assert.ok(evidence.every(({ command }) => command.call.command === source), source);
  }
});

test("ignores local, dry-run, non-install, config-overridden, and ambiguous option forms", () => {
  for (const source of [
    "npm install pkg", "npm i --global=false pkg", "npm i --global false pkg", "npm i -g false pkg",
    "npm i -g --no-global pkg", "npm i --global=false -g pkg", "npm --global=maybe i pkg", "npm i -- -g pkg",
    "npm i --location=global pkg", "npm i -g --prefix /other pkg", "npm --prefix=/other i -g pkg", "npm i -g -C /other pkg",
    "env npm_config_prefix=/other npm i -g pkg", "PREFIX=/other npm i -g pkg", "DESTDIR=/other npm i -g pkg",
    "export NPM_CONFIG_GLOBAL=false && npm i -g pkg", "NPM_CONFIG_LOCATION=project npm i -g pkg",
    "NPM_CONFIG_USERCONFIG=/other/npmrc npm i -g pkg", "HOME=/other npm i -g pkg",
    "npm install -g --dry-run pkg", "npm --dry-run=true i -g pkg", "npm --dry-run=false i -g pkg",
    "NPM_CONFIG_DRY_RUN=true npm i -g pkg", "NpM_CoNfIg_DrY_rUn=true npm i -g pkg", "PATH=/other npm i -g pkg",
    "npm i -g --workspace app pkg", "npm -g --unknown value i pkg", "npm i -g --ignore-scripts=maybe pkg",
    "npm uninstall -g pkg", "npm update -g pkg", "npm install -g", "/different/npm i -g pkg", "echo 'npm i -g pkg'",
  ]) assert.deepEqual(detect(source), [], source);
  const [segment] = parseShellCall(call("NPM_CONFIG__AUTH_TOKEN=private npm i -g pkg"));
  assert.deepEqual(segment.context.scopeOverrides, {});
  assert.deepEqual(detectNpm(segment), []);
});

test("rejects aliases, URLs, paths, expansions, option-like specs, and malformed package names", () => {
  for (const spec of [
    "alias@npm:real", "github:user/repo", "user/repo", "https://example.invalid/pkg.tgz", "real@https://example.invalid/pkg",
    "file:../pkg", "./pkg", "/tmp/pkg", "-pkg", "@scope", "@/pkg", "@scope/pkg/extra", "@scope/pkg@", "@scope/pkg@@tag",
    "'too many words'", "pkg@$TAG", "pkg@$(echo latest)", "pkg@`echo latest`", "'pkg@$TAG'", "'foo;bar'", "Pkg", "node_modules",
  ]) assert.deepEqual(detect(`npm i -g valid ${spec}`), [], spec);
  assert.deepEqual(detect("npm i -g -- --help"), []);
});

test("keeps literal sudo or ambiguous execution evidence manual and excludes failed calls", () => {
  for (const source of ["sudo npm i -g pkg", "false && npm i -g pkg; true", "npm i -g pkg || echo fallback"]) {
    const [evidence] = detect(source);
    assert.equal(evidence?.manualOnly, true, source);
    assert.equal(evidence?.normalizedName, "pkg");
  }
  const failed = { ...call("npm i -g pkg"), result: { isError: false, exitCode: 1 } };
  assert.deepEqual(parseShellCall(failed).flatMap(detectNpm), []);
});
