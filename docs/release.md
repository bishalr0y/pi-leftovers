# Releasing pi-leftovers

This checklist is for the maintainer. Nothing here is run by CI or by an
agent: publishing needs your npm credentials, and tags are created by you.

## 1. Prepare (no credentials needed)

```sh
git switch main && git pull --ff-only
npm ci && npm run check                       # typecheck and every test
LEFTOVERS_INTEGRATION_REQUIRED=1 npm run test:integration   # needs npm next to the running Node
npm view pi-leftovers name version            # first release: expect E404 (name is free)
npm pack --json --ignore-scripts              # writes pi-leftovers-<version>.tgz
shasum -a 256 pi-leftovers-<version>.tgz
npm publish --dry-run --ignore-scripts        # prints contents; publishes nothing
```

Audit the `npm pack --json` file list. It must contain only `LICENSE`,
`README.md`, `package.json` and `src/**`. There must be no tests, fixtures,
logs, `.env`, state files or maps, and `package.json` must define no
`preinstall`, `install`, `postinstall`, `prepare`, `prepublish` or `prepack`
script. Every relative import under `src/` must resolve inside the tarball.

Also check, and report rather than rename on conflict:

- the package name is unclaimed on the registry (`npm view`);
- no package on <https://pi.dev/packages> or in `npm search pi-package leftovers`
  uses the name or registers a `/leftovers` slash command.

## 2. Smoke-test the packed artifact

Use a disposable agent directory so nothing touches your real Pi state. Keep
your normal `HOME` (overriding it breaks the `pi` launcher) and strip any
`PI_*` variables inherited from another Pi session:

```sh
work=$(mktemp -d); agent=$(mktemp -d)
mkdir -p "$agent/sessions/--smoke--"                  # add one synthetic session file here
tar -xzf pi-leftovers-<version>.tgz -C "$work"
env -i PATH="$PATH" HOME="$HOME" PI_CODING_AGENT_DIR="$agent" PI_OFFLINE=1 \
  pi --no-session -p -e "$work/package/src/index.ts" '/leftovers list'
```

Expect the list on **stderr** and exit code 0. A disposable agent directory
has no model credentials, so the slash command must be handled by the
extension without a model call. `list` is read-only: no `leftovers/` directory
is created and the session file is unchanged. Delete `$work` and `$agent`.

## 3. Publish (maintainer only)

1. Confirm `package.json` `version` is the intended version and `main` has the
   merged release commit.
2. `npm login` with an account that may publish `pi-leftovers`.
3. `npm publish --ignore-scripts`. The package is unscoped, so it is public by
   default. Add `--provenance` only when publishing from GitHub Actions with
   `permissions: id-token: write`; provenance is not available from a laptop.
4. Create the tag yourself, for example `git tag v<version> && git push origin v<version>`.
5. Verify the registry install in a disposable agent directory:
   `PI_CODING_AGENT_DIR=$(mktemp -d) pi install npm:pi-leftovers` then run
   `/leftovers list`.

## 4. Roll back or deprecate

- Prefer deprecation: `npm deprecate pi-leftovers@<version> "reason; use <fixed version>"`.
- Move the default install to a good version with
  `npm dist-tag add pi-leftovers@<good version> latest`.
- `npm unpublish pi-leftovers@<version>` is only allowed within npm's window
  (72 hours, with no dependents) and permanently reserves that version number;
  publish a patch release instead whenever possible.
- A bad release never needs any change to users' Pi state: removals are
  recorded only in `<agentDir>/leftovers/state.json`, which this tool never
  rewrites on upgrade.
