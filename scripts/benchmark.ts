// Usage: node scripts/benchmark.ts [sessions]   (offline; writes only under the OS temp directory)
import { runBenchmark } from "../fixtures/benchmark.ts";

const requested = Number(process.argv[2] ?? 100);
const sessions = Number.isInteger(requested) && requested > 0 && requested <= 5000 ? requested : 100;
const report = await runBenchmark({ sessions });
console.log(JSON.stringify(report, (_key, value) => typeof value === "number" && !Number.isInteger(value) ? Math.round(value * 10) / 10 : value, 2));
console.log(`\nwarm extraction ${report.warmExtractionMs.toFixed(1)} ms (target < 1000 ms), warm end-to-end ${report.warmEndToEndMs.toFixed(1)} ms, `
  + `${report.warmSessionReads} session reads, ${report.probeCalls} probes, ${report.processesSpawned} processes.`);
