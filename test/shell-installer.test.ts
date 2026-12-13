import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import "../fixtures/network-guard.mjs"; // any socket or DNS use in this file throws
import { adapterConformance } from "../fixtures/adapter-conformance.ts";
import type { ShellCall } from "../src/contracts.ts";
import { formatLeftovers, scanLeftovers } from "../src/list.ts";
import { findInstallerPipelines, redactUrl, shellInstallerAdapter } from "../src/managers/shell-installer.ts";
import { reviewLeftovers } from "../src/review.ts";
import { createDecisionStore } from "../src/state.ts";

const secretUrl = "https://deploy:hunter2@get.example.dev/dl/ghp_abcdefghijklmnopqrstuvwxyz0123/install.sh?token=s3cr3t-value#frag";
const secrets = ["hunter2", "deploy:", "ghp_", "s3cr3t", "token=", "frag", "API_TOKEN", "private-env"];
const call = (command: string): ShellCall => ({ command, cwd: "/fixture/project", sessionId: "s", sessionPath: "/fixture/s.jsonl",
  callId: "c", timestamp: Date.now() - 60_000, result: { isError: false, exitCode: 0 } });

adapterConformance({
  adapter: shellInstallerAdapter,
  installed: ["sh.rustup.rs", "get.example.dev"],
  matching: [
    "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh",
    "curl -fsSL https://get.example.dev/install.sh | sh -s -- --yes",
    "wget -qO- https://get.example.dev/install.sh | bash",
    "wget -O - https://example.org/i.sh | sudo bash",
    `API_TOKEN=private-env curl -fsSL '${secretUrl}' | /bin/bash -e`,
  ],
  rejected: [
    "echo 'curl -fsSL https://get.example.dev/install.sh | sh'", "# curl https://get.example.dev/i.sh | sh",
    "curl -fsSL -o install.sh https://get.example.dev/i.sh", "curl -O https://get.example.dev/i.sh", "wget https://get.example.dev/i.sh",
    "curl https://get.example.dev/i.sh | tee i.sh", "curl https://get.example.dev/i.sh | bash install.sh",
    "curl https://get.example.dev/i.sh | bash -c 'echo hi'", "bash -c \"$(curl -fsSL https://get.example.dev/i.sh)\"",
    "curl $URL | sh", "curl https://a.example.dev/x https://b.example.dev/y | sh", "curl ftp://get.example.dev/i.sh | sh",
    "curl https://get.example.dev/i.sh > i.sh && sh i.sh", "cat install.sh | sh",
  ],
  fixture: async () => ({ respond: () => assert.fail("report-only adapter must not probe") }),
});

test("redacts credentials, query and secret-like path segments, keeping only the host as cached identity", () => {
  assert.deepEqual(redactUrl(secretUrl), { host: "get.example.dev",
    url: "https://get.example.dev/dl/<redacted>/install.sh <credentials/query redacted>" });
  assert.equal(redactUrl("https://sh.rustup.rs")?.url, "https://sh.rustup.rs/");
  assert.equal(redactUrl("file:///etc/passwd"), undefined);
  const [found] = findInstallerPipelines(call(`API_TOKEN=private-env curl -fsSL '${secretUrl}' | sudo bash -s -- --yes`));
  assert.deepEqual({ ...found, segment: undefined }, { downloader: "curl", host: "get.example.dev", shell: "bash", sudo: true,
    url: "https://get.example.dev/dl/<redacted>/install.sh <credentials/query redacted>", segment: undefined });
  const display = shellInstallerAdapter.describeSource(shellInstallerAdapter.detect(found.segment)[0], "none");
  assert.match(display, /^curl https:\/\/get\.example\.dev\/dl\/<redacted>\/install\.sh <credentials\/query redacted> \| sudo bash .*do not re-run/);
  for (const secret of secrets) assert.ok(!display.includes(secret), secret);
});

async function session(t: TestContext, command: string) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-leftovers-installer-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const dir = join(agentDir, "sessions", "--fixture--");
  await mkdir(dir, { recursive: true });
  const time = Date.now() - 60_000;
  await writeFile(join(dir, "s.jsonl"), [
    { type: "session", version: 3, id: "s", cwd: "/fixture/project", timestamp: new Date(time).toISOString() },
    { type: "message", timestamp: new Date(time).toISOString(), message: { role: "assistant", timestamp: time,
      content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] } },
    { type: "message", timestamp: new Date(time).toISOString(), message: { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false,
      content: [{ type: "text", text: "installed private-output" }] } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  return agentDir;
}

test("listed and reviewed as unknown with investigation guidance: no probe, replay, Remove, or leaked secrets", async (t) => {
  const agentDir = await session(t, `API_TOKEN=private-env curl -fsSL '${secretUrl}' | sudo bash`);
  const registry = [shellInstallerAdapter];
  const createProbe = () => ({ run: async () => assert.fail("installer evidence must not be probed") });
  const report = await scanLeftovers({ agentDir, registry, createProbe });
  assert.deepEqual(report.candidates.map(({ confidence, evidence }) => [confidence, evidence.manager, evidence.normalizedName]),
    [["unknown", "shell-installer", "get.example.dev"]]);
  const list = formatLeftovers(report);
  assert.match(list, /Unknown \| shell-installer get\.example\.dev/);

  const prompts: { title: string; options: string[] }[] = [];
  const notes: string[] = [];
  await reviewLeftovers(report, {
    async select(title, options) { prompts.push({ title, options }); return options[0]; },
    notify(message) { notes.push(message); },
  }, { state: createDecisionStore({ agentDir }), registry });
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].options, ["Skip for now", "Keep", "Stop"]);
  assert.match(prompts[0].title, /Source \(redacted excerpt\): curl https:\/\/get\.example\.dev\/dl\/<redacted>\/install\.sh .*\| sudo bash/);
  assert.match(prompts[0].title, /Manual review only/);

  const cacheDir = join(agentDir, "leftovers", "cache");
  const cached = (await Promise.all((await readdir(cacheDir)).map((name) => readFile(join(cacheDir, name), "utf8")))).join("\n");
  assert.match(cached, /get\.example\.dev/);
  const visible = [list, cached, ...notes, ...prompts.map(({ title }) => title)].join("\n");
  for (const secret of [...secrets, "private-output"]) assert.ok(!visible.includes(secret), secret);
});
