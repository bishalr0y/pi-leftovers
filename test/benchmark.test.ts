import assert from "node:assert/strict";
import { test } from "node:test";
import { runBenchmark } from "../fixtures/benchmark.ts";

test("100 unchanged sessions: warm extraction is under one second, served from cache, with no reads, probes or processes", { timeout: 60_000 }, async () => {
  const report = await runBenchmark({ sessions: 100 });
  console.log(`benchmark ${JSON.stringify(report)}`);
  assert.equal(report.sessions, 100);
  assert.equal(report.warmCacheHits, 100);
  assert.equal(report.warmSessionReads, 0, "warm runs must not re-read unchanged sessions");
  assert.equal(report.processesSpawned, 0);
  assert.equal(report.probeCalls, 0);
  assert.equal(report.managersInspected, 12, "each registered manager with evidence is inspected exactly once per scan");
  assert.equal(report.inspectCalls, 12);
  assert.ok(report.candidates > 0);
  assert.ok(report.warmExtractionMs < 1000, `warm extraction took ${report.warmExtractionMs.toFixed(1)} ms (target < 1000 ms)`);
});
