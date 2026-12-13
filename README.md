# pi-leftovers

pi-leftovers reviews global package installs found in historical Pi sessions. The current extension lists npm evidence only; it does not remove anything.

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

For a focused test run, pass a file or a name filter to Node's test runner:

```sh
npm test -- test/index.test.ts
npm test -- --test-name-pattern='no-op Pi factory'
```
