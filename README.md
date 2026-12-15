<p align="center">
  <img src="assets/hero.gif" alt="The /leftovers panel in Pi: a scan lists packages an agent installed, one is opened, Remove is chosen, and the list comes back with a verified removal" width="900">
</p>

<h1 align="center">pi-leftovers</h1>

<p align="center">
  <b>Find what your coding agent installed on your machine. Review it. Remove it, one at a time.</b>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/pi-leftovers"><img alt="npm" src="https://img.shields.io/npm/v/pi-leftovers?style=flat-square&color=82aaff&labelColor=1e2030"></a>
  <a href="https://www.npmjs.com/package/pi-leftovers"><img alt="npm weekly downloads" src="https://img.shields.io/npm/dw/pi-leftovers?style=flat-square&label=downloads&color=82aaff&labelColor=1e2030"></a>
  <a href="https://github.com/bishalr0y/pi-leftovers/actions/workflows/package-checks.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/bishalr0y/pi-leftovers/package-checks.yml?style=flat-square&label=checks&color=c3e88d&labelColor=1e2030"></a>
  <img alt="Linux and macOS" src="https://img.shields.io/badge/platform-linux%20%7C%20macOS-c099ff?style=flat-square&labelColor=1e2030">
  <img alt="Node 22.19+" src="https://img.shields.io/badge/node-%E2%89%A522.19-ffc777?style=flat-square&labelColor=1e2030">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-4fd6be?style=flat-square&labelColor=1e2030"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#using-the-panel">Using the panel</a> ·
  <a href="#supported-managers">Managers</a> ·
  <a href="#safety-model">Safety</a> ·
  <a href="#privacy-offline-behavior-and-storage">Privacy</a>
</p>

---

Coding agents install things: a CLI with `npm install -g`, a formatter with `go install`, a tool with `brew` or `cargo`. Weeks later they are still on your machine, and nobody remembers why.

**pi-leftovers** reads your **saved Pi sessions**, finds the install commands the agent ran, checks what is still installed, and lets you review each one. It removes a package only when you choose **Remove** for that package, after checking again that it is the same install the agent made.

|  |  |
| --- | --- |
| 🔎 **Finds** | Global installs from npm, pip, pipx, uv, Cargo, Homebrew, Go, Docker, Playwright, apt and shell installers, across all saved sessions |
| ✅ **Verifies** | Confirms each package is still installed, and matches it to the install result or install time |
| 🧹 **Removes** | One package at a time, with the exact command shown first, re-checked right before it runs, and confirmed gone afterwards |
| 🔒 **Stays local** | No network, no model calls, never writes to your sessions, never runs `sudo` |

It does not clean up an agent's own caches or session files, and it can't prove a package is yours or undo a removal.

## Install

```sh
pi install npm:pi-leftovers
```

Then run `/leftovers` in Pi. Requires Linux or macOS, Node.js 22.19.0 or later, and Pi (tested with 1.10.0). From a source checkout: `pi -e ./src/index.ts`.

## Commands

| Command | What it does |
| --- | --- |
| `/leftovers` | Opens the review panel: High, Medium and Unknown items, newest first |
| `/leftovers all` | Same, including items marked Probably yours |
| `/leftovers list` | Read-only list, in every mode |
| `/leftovers kept` | Shows packages you kept; in the TUI, select one to unkeep it |

## Using the panel

`/leftovers` opens one floating panel over the conversation. It stays open, at the same size, from the scan until you close it.

| Key | Action |
| --- | --- |
| `↑` `↓` or `j` `k` | Move |
| `Enter` | Open the package, or choose the highlighted action |
| `Esc` | Go back, or close |
| `PgUp` `PgDn` | Scroll long details on small terminals |

**The list.** Each row shows the package, its manager, the install date and a status. The selected row is highlighted, and its details appear under the list. Opening a package changes nothing.

| Status | Meaning |
| --- | --- |
| **● Ready** | Installed, and the agent's install is confirmed. You can review a removal. |
| **◐ Manual** | Installed, but Leftovers won't remove it (for example, it was installed with `sudo`). It shows the command to run yourself. |
| **○ Unverified** | Leftovers couldn't confirm whether it is installed. |

**A package.** The card shows the manager, the location, when and where it was installed, the confidence, the exact command Pi ran, and the exact command **Remove** will run. Then choose:

- **Skip for now** (the default): leave it installed and move on.
- **Keep**: hide it from future scans until you unkeep it with `/leftovers kept`.
- **Remove**: uninstall it. The highlight turns red when Remove is selected.

When a removal finishes, the panel goes back to the list and shows the result at the top, for example **✓ Removed cowsay@1.6.0. Verified it's gone.** If a removal can't run, the package stays in the list with the reason.

**Remove** appears only when the source session still matches, the item is eligible, and the manager prepared an exact action. Right before it runs, Leftovers checks the install again and stops if anything changed. A removal is recorded only after the package is confirmed gone. There is no bulk option. Items with `sudo`, ambiguity, a version that can't be verified, or a manual-only manager show guidance only. Outside the TUI (print, JSON, RPC), every command only lists: it never prompts or removes anything.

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
- **Shell coverage**: only commands from the built-in `bash` tool, for calls that did not fail. Literal commands, `&&` chains and bounded `sh -c` are understood. A successful `tail` alone does not prove an install ran. For literal install pipelines, including semicolon-separated batches, Leftovers checks each item separately. It can match a Homebrew keg summary, a single global npm install with an “added packages” result, or a pip user install success line to live inventory within the recorded call window. For Go it checks the embedded import path, version and binary timestamp. A single piped Cargo install needs a matching crates.io version, executable and timestamp; if only the final success line survived, the binary must have been written during the call. Missing or conflicting evidence stays manual-only. Other redirects and heredocs are skipped. `;`, `||`, expansions and control flow are skipped or marked uncertain, a sourced activation script marks the command uncertain, and `sudo` makes it guidance-only.
- **Blind spots**: installs run through other tools (including scripts that call a shell from inside a `codemode`-style sandbox), by hand outside Pi, in another editor's agent, or in sessions that have been deleted, pruned or are unreadable are not seen. Apart from Go’s `@latest` and pip ranges confirmed by pip’s exact `Successfully installed name-version` line, version tags and ranges are not stored, so a requested version that cannot be verified against the installed version blocks removal.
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
- macOS has no `dpkg`, so apt rows there are unknown. On macOS, Leftovers checks the Command Line Tools Python directly instead of trusting the `/usr/bin/python3` launcher. Mismatched interpreters remain unverified.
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
