<p align="center">
  <img src="assets/hero.gif" alt="pi-leftovers: scan historical Pi sessions, review leftover host installs, remove one at a time" width="760">
</p>

# pi-leftovers

[![CI](https://github.com/bishalr0y/pi-leftovers/actions/workflows/package-checks.yml/badge.svg)](https://github.com/bishalr0y/pi-leftovers/actions/workflows/package-checks.yml)
[![npm](https://img.shields.io/npm/v/pi-leftovers.svg)](https://www.npmjs.com/package/pi-leftovers)

**Scan historical Pi sessions. Review leftover host installs. Remove one at a time.**

pi-leftovers is a Pi extension for the *host*: packages, binaries, and images a coding agent installed on your machine. It reads **saved Pi sessions**, lists what it can still see, rates each row honestly, and will remove an item only after you pick **Remove** in the TUI — one at a time, never in bulk.

It is not an agent-state cleaner. Tools that tidy an agent's caches and session files solve a different problem. This tool never guarantees a complete history, never proves ownership, and cannot roll a removal back.

```sh
pi install npm:pi-leftovers
```

Linux or macOS, Node.js 22.19.0 or later, and Pi (tested with 1.10.0; Pi supplies its SDK at runtime). From a source checkout: `pi -e ./src/index.ts`.

## Commands

| Command | Behavior |
| --- | --- |
| `/leftovers list` | Read-only list in every mode |
| `/leftovers` | TUI review of High, Medium and Unknown items, newest first |
| `/leftovers all` | Same review, including Probably yours |
| `/leftovers kept` | Show keeps; in the TUI, select one to Unkeep |

In the review, **Skip for now** is the default (Enter). Escape or **Stop** ends the review. **Keep** persists for that exact manager and scope until you clear it. **Remove** appears only when the source session still matches, the item is eligible, and the manager prepared an exact, fixed action; that action is re-verified against fresh inventory immediately before it runs, and removal is recorded only after the item is confirmed gone. There is no bulk option. Items with sudo, ambiguity, a stale or redacted version selector, or a manual-only manager show guidance only. Outside the TUI (print, JSON, RPC) every command only lists: it never prompts or mutates.

Sample `/leftovers list` output (a synthetic run; the `apt` row shows guidance only):

```text
Scanned 1 Pi session(s) (0 cache hit(s)): 3 shown, 1 gone, 0 unknown, 0 skipped.

High | apt jq@3.2.0 | /var/lib/dpkg | --home-me-app-- | 2025-01-03T00:00:00.002Z
  Observed mtime is within 30 minutes of the recorded command. Directory mtime is a weak signal, not proof of ownership. The recorded command used sudo. The detector marked this evidence as manual-only.

High | pip httpie@3.2.0 | /usr/bin/python3 | --home-me-app-- | 2025-01-03T00:00:00.001Z
  Observed mtime is within 30 minutes of the recorded command. Directory mtime is a weak signal, not proof of ownership.

High | npm cowsay@1.6.0 | /home/me/.npm-global | --home-me-app-- | 2025-01-03T00:00:00.000Z
  Observed mtime is within 30 minutes of the recorded command. Directory mtime is a weak signal, not proof of ownership.
```

Sample review dialog (TUI uses your Pi theme: bold package name, colored confidence, highlighted Remove command):

```text
Leftovers 1 of 2
npm cowsay@1.6.0

Confidence  High — install time is close to the recorded command (not proof of ownership)
Installed   /home/me/.npm-global
Found in    --home-me-app--
When        2025-01-03T00:00:00.000Z

What the agent ran
  npm install --global cowsay@1.6.0

Why this rating
  Observed mtime is within 30 minutes of the recorded command. Directory mtime is a weak signal, not proof of ownership.

If you choose Remove, this exact command will run (no shell):
  /usr/local/lib/node_modules/npm/bin/npm-cli.js --global --offline --ignore-scripts ... uninstall -- cowsay

Skip leaves it. Keep hides it until you unkeep. Stop ends the review.
→ Skip for now
  Keep
  Remove
  Stop
```

Noninteractive use: with the extension loaded, pass `'/leftovers list'` as a CLI prompt, or send it in an RPC `prompt` request. The extension handles it without starting an agent turn. RPC callers receive the list in a `notify` UI request and must display it; print and JSON callers get it on **stderr**, not Pi's stdout stream. Use `--no-session` if you also want Pi itself to avoid saving the invocation.

## Supported managers

Detection reads the literal command that ran; inspection is a fixed, read-only, offline look at the current machine; removal, where offered, is one exact action chosen by the adapter, never text taken from a session.

| Manager | Detects | Inspects locally | Remove (TUI only) |
| --- | --- | --- | --- |
| npm | `npm install -g` / `--global` | npm beside the Node that runs Pi, offline | `npm uninstall` of one package in that prefix |
| pip | `pip`, `pip3`, `python -m pip install` outside virtual environments | `.dist-info` metadata of the selected system Python (user and system scopes) | `pip uninstall` through that same interpreter, if not externally managed |
| pipx | `pipx install`, `pipx inject` | `pipx list --json`, venv directory | `pipx uninstall` for a plain, index-sourced env in the default home |
| uv | `uv tool install` | `uv tool list` / `uv tool dir`, offline | `uv tool uninstall` for a verified tool in that home |
| uv-pip | `uv pip install --system` | dist-info metadata plus `uv python find --system` | `uv pip uninstall --system` for a verified system distribution |
| cargo | `cargo install` | `cargo install --list` plus `.crates2.json` per install root | `cargo uninstall` for crates.io installs only |
| brew | `brew install` (formulae and casks) | Cellar and Caskroom receipts under `brew --prefix` | `brew uninstall --formula` for stable core formulae with no dependents; casks guidance only |
| apt | `apt` / `apt-get install` | `dpkg-query` (installed, not residual config) | none: shows a copy-only `sudo apt remove` command |
| docker | `docker pull`, `docker run` | local daemon image and container lists | `docker image rm` for one tagged `pull`; a `run` is never proof of a pull |
| go | `go install path@version` | embedded build metadata from `go version -m` | removes one verified binary file in the Go bin directory |
| playwright | `playwright install [browser]` | browser cache layout and client markers | removes one revision directory proven unshared |
| shell-installer | `curl` / `wget` piped into `sh`/`bash` | none | none: reported for investigation only |

Every manager is listed only if its own tool is found in a trusted location; otherwise its rows stay **Unknown** with an "inventory unavailable" note. Nothing is probed for a manager that no session mentions.

## How to read the results

- **High**: the current install's modification time is within 30 minutes after the recorded command. **Medium**: within 24 hours. **Probably yours** (hidden unless `all`): later than 24 hours or older than the command, so the package may have been reinstalled. **Unknown**: the current install could not be verified. **Gone**: confirmed absent.
- These are time-based hints, not proof of ownership. Directory timestamps are weak signals, and a later reinstall or an unrelated install of the same name is indistinguishable. An item can be eligible without being yours.
- **Scope** is part of identity: the same name in two npm prefixes, Python interpreters or install roots is two items. Scope comes from your current environment, never from a historical `PATH`, prefix or configuration.
- **Shell coverage**: only commands from the built-in `bash` tool, for calls that did not fail. Literal commands, `&&` chains and bounded `sh -c` are understood. `;`, pipes, `||`, expansions, heredocs and control flow are skipped or marked uncertain, a sourced activation script marks the command uncertain, and `sudo` makes it guidance-only.
- **Blind spots**: installs run through other tools (including scripts that call a shell from inside a `codemode`-style sandbox), by hand outside Pi, in another editor's agent, or in sessions that have been deleted, pruned or are unreadable are not seen. Version tags and ranges are not stored, so a requested version that cannot be verified against the installed version blocks removal.
- **Manual-only fallbacks**: whenever the evidence, scope, version, ownership or tooling is uncertain, the item shows guidance and the Remove choice does not appear.

## Privacy, offline behavior and storage

pi-leftovers makes no network requests and no model calls. It only reads Pi's saved sessions and runs fixed, read-only, offline inventory commands from trusted locations in a scratch directory with a minimal environment. It never writes to session files.

- **Evidence cache**: `<agentDir>/leftovers/cache` (Pi's agent directory) holds hashed paths and extracted manager, package name and a redacted version selector per session. No commands, environment values or output are stored. It is disposable; to reset it, close Pi and delete that directory. It is rebuilt on the next TUI scan. Non-TUI scans never write it.
- **Decision state**: `<agentDir>/leftovers/state.json` holds your keeps and verified removals (timestamps and hashed session references only). It is separate from the cache; do not delete it to "reset" a scan. See [docs/decision-state.md](docs/decision-state.md) for recovery.

## Safety model

- One item at a time, only from the TUI, only after you pick **Remove**; the dialog shows the exact action.
- Before it runs, the plan is rebuilt from fresh inventory and compared with what you reviewed; any change blocks it. Afterwards, absence in the original scope must be confirmed before anything is recorded.
- Actions are fixed argv through pinned, trusted executables, never a shell and never text from a session. File removal (Go binaries, Playwright revisions) is limited to one verified entry in a private, manager-owned directory; see [docs/filesystem-removal.md](docs/filesystem-removal.md).
- No `sudo` is ever executed, no force, prune, purge or autoremove, and no network.

## Known limitations

- No complete history, no ownership proof, no rollback. A removed package is not recoverable by this tool.
- Time-based confidence can be wrong in both directions.
- Managers installed in unusual locations, custom prefixes set only inside a command, and tools outside the trusted install roots are reported as unknown rather than guessed.
- macOS has no `dpkg`, so apt rows there are unknown. Some macOS system Python shims differ from the interpreter they run, which keeps pip/uv-pip results unknown.
- A scan times out after 15 seconds; press Escape to cancel sooner.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| "`<manager>` inventory unavailable" | The tool is not in a trusted location, or its inventory could not be read. The rows stay Unknown; nothing was removed. |
| "No installs to list." | No supported install commands were found in saved sessions, or every item is Gone, kept or hidden as Probably yours (`/leftovers all`). |
| Results look stale | Close Pi, delete `<agentDir>/leftovers/cache`, and rescan. Never delete `state.json`. |
| Warning about decision state | Destructive review is disabled until the state is trusted again; see [docs/decision-state.md](docs/decision-state.md). |
| "Leftovers scan timed out." | Re-run; the cache makes warm scans fast. |

## Development

Use Linux or macOS with Node.js 22.19.0 or later. The scaffold targets Pi 1.10.0, pinned as the development SDK.

```sh
npm ci
npm run check        # typecheck and run all tests
npm run bench        # offline warm-scan benchmark (see docs/acceptance.md)
npm pack --dry-run   # inspect package contents without publishing
```

To publish: bump `package.json` `version`, add a `## [x.y.z]` section to
`CHANGELOG.md`, then `git tag -a vX.Y.Z -m vX.Y.Z && git push origin main vX.Y.Z`.
The **Publish** workflow publishes to npm (OIDC trusted publishing) and opens the
GitHub release from that changelog section. See [docs/release.md](docs/release.md).
Do not `npm publish` from a laptop.

The isolated cleanup-loop integration test uses the real npm next to the running Node, local fixture tarballs, and temporary HOME, Pi agent directory and npm prefixes. It blocks socket and DNS use and runs npm with offline, script-disabled flags. It is skipped if npm is not next to Node, unless required:

```sh
LEFTOVERS_INTEGRATION_REQUIRED=1 npm run test:integration
```

For a focused run, pass a file or a name filter: `npm test -- test/index.test.ts` or `npm test -- --test-name-pattern='no-op Pi factory'`.

More: [adding a manager](docs/adding-a-manager.md), [acceptance and benchmark](docs/acceptance.md), [decision state](docs/decision-state.md), [filesystem removal](docs/filesystem-removal.md), [release checklist](docs/release.md).
