# Acceptance and benchmark

Everything here is offline and host-independent. Sessions are synthetic, the
real manager registry, detectors, evidence cache, reconciler, list and review
code run unchanged, and only each manager's host inspection is replaced by an
in-memory inventory. Nothing is installed, run or removed, and no transcript
is written.

## Commands

```sh
npm run check                                  # typecheck plus every test below
node --test test/matrix.acceptance.test.ts     # cross-manager acceptance
node --test test/benchmark.test.ts             # 100-session warm-scan assertion
npm run bench                                  # prints the benchmark report (JSON); optional session count, e.g. npm run bench -- 500
LEFTOVERS_INTEGRATION_REQUIRED=1 npm run test:integration   # real npm in a disposable prefix (needs npm on PATH)
```

## What `test/matrix.acceptance.test.ts` proves

- Every registered manager has a sample command and produces evidence; adding
  an adapter without a sample fails the suite.
- A mixed scan lists all managers, inspects each exactly once, and the second
  run is served from the cache.
- Managers without evidence cost no runtime lookup, inspection or process.
- The same name under different managers stays separate; duplicate commands
  across and within sessions collapse into one candidate.
- Stale installs never reach High confidence and are hidden by default.
- A missing executable, an unreadable inventory and an adapter that throws are
  each contained to their own manager; cancellation still stops the scan.
- Manual-only policies (sudo, casks, custom prefixes, `docker run`, shell
  installers, apt) stay ineligible for removal.
- Scan and review spawn no process, open no socket (the network guard throws),
  leave every session file byte-identical, and never offer Remove without an
  executor.

## Benchmark

`fixtures/benchmark.ts` writes 100 unchanged synthetic sessions (16 commands
each, noise included), runs one cold scan, then five warm runs, and reports the
medians. **Warm extraction** is evidence extraction only (stat plus cached
evidence). **Warm end-to-end** adds per-manager inspection and reconciliation.
Probe, runtime-lookup, inspection and spawned-process counts are reported
separately. The CI test asserts the 1 second warm-extraction target, 100 cache
hits, zero session reads, zero probes and zero processes.

Reference run (macOS 27.2, arm64, Node v26.13.1): cold 54 ms, warm extraction
10.7 ms, warm end-to-end 11.6 ms, 12 managers inspected once each, 0 probes,
0 processes. CI runs the same test on Node 22.19.0: Ubuntu 24.04 on pull
requests and pushes to main, and macOS 15 weekly or on demand via the
[macOS compatibility workflow](../.github/workflows/macos-compatibility.yml).

## Limitations

- Host inspection is synthetic here by design. Each adapter's own test suite
  covers its real inspection against sanitized recordings; the integration test
  covers real npm. No toolchain matrix is installed on a user machine.
- Timings from shared CI runners are noisy; the assertion is deliberately 100x
  looser than the measured value and the numbers above are the reference.
