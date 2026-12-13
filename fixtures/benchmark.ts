// Offline benchmark harness: N unchanged synthetic sessions through the real registry, cache and reconciler.
// Host inspection is replaced by an in-memory inventory so timings measure pi-leftovers itself, not installed tools.
import childProcess from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { arch, platform, release, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { scanEvidence } from "../src/evidence-cache.ts";
import { scanLeftovers } from "../src/list.ts";
import { managerAdapters } from "../src/managers/index.ts";
import { evidenceDetector, type CurrentInventory, type ManagerAdapter } from "../src/managers/types.ts";

const commands = [
  "apt install fx-apt", "brew install fx-brew", "cargo install fx-cargo", "docker pull fx-docker:1.0.0",
  "go install example.com/acme/fx-go@v1.0.0", "npm install -g fx-npm", "pip install fx-pip", "pipx install fx-pipx",
  "npx playwright install chromium", "curl -fsSL https://get.example.dev/install.sh | sh", "uv tool install fx-uv",
  "uv pip install --system fx-uvpip",
  // noise a real session contains: it must be parsed and discarded cheaply
  "ls -la", "git status --short", "npm test", "echo done && cat README.md",
];
const processMethods = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const;

export interface BenchmarkReport {
  readonly environment: { readonly node: string; readonly platform: string; readonly release: string; readonly arch: string };
  readonly sessions: number;
  readonly commandsPerSession: number;
  readonly coldMs: number;
  /** Median of the warm runs: evidence extraction only (stat + cached evidence), no inventory. */
  readonly warmExtractionMs: number;
  /** Median of the warm runs: extraction, per-manager inspection and reconciliation. */
  readonly warmEndToEndMs: number;
  readonly warmCacheHits: number;
  readonly warmSessionReads: number;
  readonly candidates: number;
  readonly managersInspected: number;
  readonly runtimeLookups: number;
  readonly inspectCalls: number;
  readonly probeCalls: number;
  readonly processesSpawned: number;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export async function runBenchmark({ sessions = 100, warmRuns = 5 }: { readonly sessions?: number; readonly warmRuns?: number } = {}): Promise<BenchmarkReport> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-leftovers-bench-"));
  try {
    const root = join(agentDir, "sessions", "--bench--");
    await mkdir(root, { recursive: true });
    const at = Date.now() - 120_000;
    for (let s = 0; s < sessions; s++) {
      const rows: object[] = [{ type: "session", version: 3, id: `bench-${s}`, cwd: "/fixture/project", timestamp: new Date(at).toISOString() }];
      commands.forEach((command, index) => rows.push(
        { type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", timestamp: at + index,
          content: [{ type: "toolCall", id: `c${index}`, name: "bash", arguments: { command: command.replace(/fx-/g, `fx-${s % 7}-`) } }] } },
        { type: "message", timestamp: new Date(at).toISOString(), message: { role: "toolResult", toolCallId: `c${index}`, toolName: "bash", isError: false } },
      ));
      await writeFile(join(root, `${String(s).padStart(4, "0")}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    }

    const counts = { runtime: 0, inspect: 0, probes: 0, managers: new Set<string>() };
    const installedAt = Date.now() - 60_000;
    const registry: ManagerAdapter[] = managerAdapters.map((adapter) => {
      const { createExecutor: _executor, ...rest } = adapter;
      return {
        ...rest,
        async runtime() { counts.runtime++; return { trustedRoots: ["/fixture"], binDirectories: ["/fixture/bin"] }; },
        async inspectCurrent(names): Promise<CurrentInventory> {
          counts.inspect++;
          counts.managers.add(adapter.id);
          const scope = `/fixture/${adapter.id}`;
          return { status: "ok", scope, inspections: names.map((normalizedName) => ({
            status: "installed" as const, installedAt,
            fingerprint: { manager: adapter.id, scope, normalizedName, executable: `/fixture/bin/${adapter.id}`, location: `${scope}/${normalizedName}`, version: "1.0.0" },
          })) };
        },
      };
    });
    const createProbe = () => ({ run: async () => { counts.probes++; return { status: "unknown" as const, reason: "unsafe" as const }; } });
    const detectors = registry.map(evidenceDetector);

    const saved = processMethods.map((name) => childProcess[name]);
    let spawned = 0;
    for (const name of processMethods) (childProcess as unknown as Record<string, unknown>)[name] = () => { spawned++; throw new Error(`${name} during benchmark`); };
    syncBuiltinESMExports();
    try {
      let started = performance.now();
      await scanLeftovers({ agentDir, registry, createProbe });
      const coldMs = performance.now() - started;
      counts.runtime = counts.inspect = 0;
      counts.managers.clear();

      const extraction: number[] = [];
      const endToEnd: number[] = [];
      let warm = await scanEvidence({ agentDir, detectors });
      for (let run = 0; run < warmRuns; run++) {
        started = performance.now();
        warm = await scanEvidence({ agentDir, detectors });
        extraction.push(performance.now() - started);
        started = performance.now();
        await scanLeftovers({ agentDir, registry, createProbe });
        endToEnd.push(performance.now() - started);
      }
      const report = await scanLeftovers({ agentDir, registry, createProbe });
      return {
        environment: { node: process.version, platform: platform(), release: release(), arch: arch() },
        sessions, commandsPerSession: commands.length, coldMs, warmExtractionMs: median(extraction), warmEndToEndMs: median(endToEnd),
        warmCacheHits: warm.cacheHits, warmSessionReads: warm.sessionReads, candidates: report.candidates.length,
        managersInspected: counts.managers.size, runtimeLookups: counts.runtime / (warmRuns + 1), inspectCalls: counts.inspect / (warmRuns + 1),
        probeCalls: counts.probes, processesSpawned: spawned,
      };
    } finally {
      processMethods.forEach((name, index) => { (childProcess as unknown as Record<string, unknown>)[name] = saved[index]; });
      syncBuiltinESMExports();
    }
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}
