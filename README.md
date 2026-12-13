# pi-leftovers

pi-leftovers reviews global npm installs found in historical Pi sessions and can remove one package at a time after you explicitly choose **Remove**.

## Commands

| Command | Behavior |
| --- | --- |
| `/leftovers list` | Read-only list in every mode |
| `/leftovers` | TUI review of High, Medium and Unknown items, newest first |
| `/leftovers all` | Same review, including Probably yours |
| `/leftovers kept` | Show keeps; in the TUI, select one to Unkeep |

In the review, **Skip for now** is the default (Enter), Escape or **Stop** ends the review, and **Keep** persists for that exact scope. **Remove** appears only when the source session still matches, the item is eligible, and a fresh npm plan was prepared; it is re-verified right before running. There is no bulk option. Sudo, ambiguous, stale, or redacted-selector items show guidance only. Outside the TUI (print, JSON, RPC) every command lists and never prompts or mutates.

Example review dialog (synthetic data):

```text
Leftovers 1/2: High | npm cowsay@1.6.0 | /home/me/.npm-global | --home-me-app-- | 2025-01-03T00:00:00.000Z
Source (redacted excerpt): npm install --global cowsay@1.6.0
Observed mtime is within 30 minutes of the recorded command. Directory mtime is a weak signal, not proof of ownership.
Exact action (argv, no shell): /usr/local/lib/node_modules/npm/bin/npm-cli.js --global --offline --ignore-scripts ... --prefix=/home/me/.npm-global uninstall -- cowsay
→ Skip for now
  Keep
  Remove
  Stop
```

## List installs

From a source checkout, run `pi -e ./src/index.ts` and enter `/leftovers list`. Each row shows the package, observed version when available, current npm prefix, project label, and why it was ranked. **High** and **Medium** are time-based hints, not proof of ownership. **Unknown** means the current installation could not be verified; **Gone** and probably-yours installs are summarized rather than listed.

The scanner reads Pi's standard sessions directory and checks only the npm installation alongside the Node runtime that launched Pi. It does not use a historical or project `PATH` or npm configuration. If that npm is missing or its prefix cannot be verified, affected results remain unknown. TUI scans can update a private, disposable evidence cache. Press Escape to cancel a TUI scan; all modes have a scan timeout.

### Noninteractive use

With Pi 1.10.0 and the extension loaded, pass `'/leftovers list'` as a CLI prompt, or send it in an RPC `prompt` request. The extension handles the slash command without starting an agent turn. RPC callers receive the list in a `notify` UI request and must display it themselves. Print and JSON callers get the list on **stderr**, not Pi's stdout text/event stream. Use `--no-session` if you also want Pi itself to avoid saving the invocation. Non-TUI scans do not write the evidence cache or decisions.

## Development

Use Linux or macOS with Node.js 22.19.0 or later. The scaffold targets Pi 1.10.0, pinned as the development SDK; Pi supplies the SDK at runtime.

```sh
npm ci
npm run check        # typecheck and run all tests
npm pack --dry-run   # inspect package contents without publishing
```

The isolated cleanup-loop integration test uses the real npm next to the running Node, local fixture tarballs, and temporary HOME, Pi agent directory and npm prefixes. It blocks socket and DNS use in the test and fixture-setup processes, and runs npm with offline, script-disabled flags. It is skipped if npm is not next to Node (for example, under `npm exec --package=node@…`), unless required:

```sh
LEFTOVERS_INTEGRATION_REQUIRED=1 npm run test:integration
```

For a focused test run, pass a file or a name filter to Node's test runner:

```sh
npm test -- test/index.test.ts
npm test -- --test-name-pattern='no-op Pi factory'
```
