# Releasing pi-leftovers

Publishing is automated: a published GitHub Release whose tag is `v<package.json
version>` runs [`.github/workflows/publish.yml`](../.github/workflows/publish.yml)
and `npm publish`es from GitHub-hosted Ubuntu with npm trusted publishing (OIDC
provenance, no `NPM_TOKEN`).

Do not `npm publish` from a laptop. Provenance is generated only on that workflow.

## One-time: trusted publisher on npm

The package name must stay `pi-leftovers`. If `npm view pi-leftovers` is not 404,
stop and do not rename.

On [npmjs.com](https://www.npmjs.com/):

1. Sign in as the account that will own `pi-leftovers`.
2. If the package does not exist yet, add a **GitHub Actions** trusted publisher
   for a new package (Packages → trusted publishing). If it already exists, use
   that package’s Settings → Trusted Publisher.
3. Set:
   - Organization or user: `bishalr0y`
   - Repository: `pi-leftovers`
   - Workflow filename: `publish.yml` (filename only, including `.yml`)
   - Environment: leave empty
   - Allowed actions: allow **`npm publish`**
4. Save. The first successful publish must happen **within 2 days** or the
   configuration expires.

No GitHub Actions secret is required. Do not add a write `NPM_TOKEN`.

## Each release

`package.json` `version` is the source of truth. Bump it on `main` first
(no git tag from `npm version` unless you intend that tag to be the GitHub
Release).

```sh
git switch main && git pull --ff-only
npm ci && npm run check
LEFTOVERS_INTEGRATION_REQUIRED=1 npm run test:integration   # needs npm next to Node
npm pack --dry-run --ignore-scripts
```

Audit `npm pack --json`: only `LICENSE`, `README.md`, `package.json`, `src/**`
and the packed `assets/hero.*`. No tests, fixtures, logs, `.env`, state files,
maps, or lifecycle scripts (`preinstall`, `install`, `postinstall`, `prepare`,
`prepublish`, `prepack`).

Then publish the GitHub Release (this creates the tag if needed):

```sh
gh release create v0.1.0 --verify-tag --generate-notes
# or, if the tag does not exist yet:
gh release create v0.1.0 --generate-notes --target main --title v0.1.0
```

The tag **must** be `v` plus the exact `package.json` version (`v0.1.0`). The
workflow checks that match, runs `npm ci && npm run check` and `npm pack`, then
`npm publish --ignore-scripts --access public`.

Watch the **Publish npm** run on the release. When it is green:

```sh
npm view pi-leftovers name version
PI_CODING_AGENT_DIR=$(mktemp -d) pi install npm:pi-leftovers
# then, in that Pi: /leftovers list
```

Optional isolated smoke test of a local tarball (no registry) is in the previous
checklist: extract `npm pack` into a temp dir and run
`pi --no-session -p -e …/src/index.ts '/leftovers list'` with a disposable
`PI_CODING_AGENT_DIR`. Keep your real `HOME`; do not point it at `/tmp`.

## Name collisions

Report rather than rename:

- registry: `npm view pi-leftovers`
- <https://pi.dev/packages> and `npm search` for another `pi-package` that
  registers `/leftovers`

## Roll back or deprecate

- Prefer deprecation: `npm deprecate pi-leftovers@<version> "reason; use <fixed version>"`.
- Move the default install with `npm dist-tag add pi-leftovers@<good version> latest`
  (from an account or a trusted publisher that is allowed to manage dist-tags).
- `npm unpublish pi-leftovers@<version>` is only allowed within npm’s window
  (72 hours, with no dependents) and permanently reserves that version number;
  publish a patch instead whenever possible.
- A bad release never needs any change to users’ Pi state: removals live only in
  `<agentDir>/leftovers/state.json`, which this tool never rewrites on upgrade.
