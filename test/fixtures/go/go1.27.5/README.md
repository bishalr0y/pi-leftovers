# go 1.27.5 `go version -m` capture

Captured on macOS (Darwin arm64) with go1.27.5, offline: `GOPROXY=file://<local proxy>`,
`GOFLAGS=-mod=mod`, `GOSUMDB=off`, `GOTOOLCHAIN=local`, `GOENV=off`, and a throwaway
`HOME`, `GOCACHE` and `GOMODCACHE`. The modules are synthetic (`example.test/...`), served
from a local directory proxy of hand-written zips. Nothing was downloaded and no real
binaries were inspected.

Each was installed with `go install <path>@<version>` into a disposable `GOBIN`:

- `example.test/fixture/tool@v1.2.3`
- `example.test/fixture/versioned/v2@v2.1.0` (major-version suffix; binary `versioned`)
- `example.test/fixture/multi/cmd/alpha@v0.9.1` and `.../cmd/beta@v0.9.1` (one module, two binaries)
- `example.test/other/tool@v0.4.0` into a second `GOBIN` (a different package with the same binary name)

Sanitized: the temporary `GOBIN` is replaced by `/fixture/go-bin`. Module hashes are those of the synthetic zips.

- `version-m-bin.txt` — `go version -m <GOBIN>` (the directory form, one process for every binary)
- `version-m-collision.txt` — the same for the collision `GOBIN`

Note that the directory form also lists symlinks, hard links and files in
subdirectories, so the adapter checks every file itself (`lstat`) rather than trusting the listing.

To reproduce (offline, disposable):

```sh
env -i PATH="$GOROOT_BIN:/usr/bin:/bin" HOME="$T/home" GOTOOLCHAIN=local GOFLAGS= GOENV=off \
  go version -m "$T/bin"
```
