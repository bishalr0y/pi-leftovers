# Adding a package manager

Each manager is one `ManagerAdapter` (see `src/managers/types.ts`). npm in
`src/managers/npm.ts` is the reference implementation.

## Files and registration

1. Create `src/managers/<id>.ts` (or `src/managers/<id>/index.ts` re-exported
   from `src/managers/<id>.ts`). `<id>` is lowercase, such as `pipx` or `uv`.
2. Export a named constant `<id>Adapter`, with dashes camel-cased:
   `brew` → `brewAdapter`, `uv-pip` → `uvPipAdapter`.
3. Register it in `src/managers/index.ts`: add one static `import` line and
   one array entry, each in **id order**. Never load adapters dynamically,
   from configuration, or from anything found in session logs.

A registry test checks the file name, export name, uniqueness and ordering.

### Parallel PRs

Adapter PRs are independent except for `src/managers/index.ts`. Touch only
your own import line and array entry there; when two PRs land in the same
spot, the conflict is two adjacent lines and is resolved by keeping both in
id order. Do not edit another adapter's file, shared contracts, or detector
versions in an adapter PR. Propose shared changes in their own PR.

## Detector cache version

`detectorVersion` starts at `1`. Bump it whenever `detect()` or
`isCacheableName()` would produce different evidence for the same command.
The evidence cache key includes every registered adapter's id and version,
so adding, removing or bumping any adapter invalidates cached extraction for
everyone. No manual cache migration is needed.

## Contract

- `detect()` is pure and synchronous. Parse the given argv only: never start a
  process, read the filesystem, expand variables, or set `identity` (the
  current installation scope is assigned later from live inventory). Mark
  sudo, ambiguous control flow, overrides and unverifiable selectors
  manual-only.
- `isCacheableName()` allows only normalized package names: no option-like,
  path, URL, whitespace or shell-metacharacter values.
- `runtime()` returns the trusted install roots for the manager on this
  machine, or `undefined` if it is not available. Missing managers are
  reported as unavailable, never as "gone".
- `probeDefinitions()` lists fixed, offline, read-only inventory operations
  with validated parameters. `inspectCurrent()` inspects **all** names with a
  constant number of probes per scope, and reports `unknown` (never `absent`)
  when inventory fails or is incomplete.
- `revalidate()` probes fresh state on every call.
- `plan()` builds actions only from the verified fingerprint, never from
  transcript text. Filesystem plans are restricted to the Go and Playwright
  shapes in [filesystem-removal.md](filesystem-removal.md); all other adapters
  use exact argv or remain manual. Report-only managers (apt, curl | sh)
  return `manual` plans and omit `createExecutor`, so review offers guidance
  but no Remove.
- `describeSource()` returns a redacted excerpt of the recognized operation,
  not the original command.

### Report-only adapters

Some evidence has no inventory at all (for example `curl … | sh`, see
`src/managers/shell-installer.ts`). Such an adapter returns no
`probeDefinitions()`, never runs a process, reports every item as `unknown`,
marks all evidence manual-only, returns only `manual` plans, and omits
`createExecutor`. The conformance suite detects an empty probe list and
checks these rules instead of the batching and revalidation checks.

A manager that is never referenced by evidence is never resolved or probed.

## Conformance tests

Call `adapterConformance()` from `fixtures/adapter-conformance.ts` in a test
file (see `test/managers.test.ts`) with matching and rejected commands, at
least two installed names, and a fixture that answers probe requests from
recorded output. It checks that matching is pure, inspection is batched,
missing managers are unknown, revalidation is fresh, uncertain evidence
stays manual, and argv depends only on the fingerprint. Add adapter-specific
tests alongside it.

## Recording fixtures

Commit real inventory output under `test/fixtures/<id>/<manager-version>/`
with a `README.md` stating the manager version, OS and architecture, and
exact capture commands (see `test/fixtures/npm/11.20.0/`).

- Capture from a disposable prefix/home containing synthetic package names
  you created locally. Do not download packages, and do not capture your own
  installed tools.
- Replace temporary paths with neutral placeholders such as
  `/fixture/<id>-prefix`, and remove user names, host names, tokens and
  timestamps that identify a machine.
- Tests replay fixtures through fake probes or a fake binary in a temporary
  directory. They must not remove real packages or contact the network.
