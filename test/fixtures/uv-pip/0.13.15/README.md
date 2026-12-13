# uv 0.13.15 `uv pip --system` capture

Captured on macOS (arm64) with uv 0.13.15 installed with pip into a throwaway
virtual environment that was deleted afterwards. Nothing was installed globally
and no package was installed or removed.

Run with an empty environment except `PATH=/usr/bin:/bin`, an empty `HOME`,
`UV_OFFLINE=1`, `UV_PYTHON_DOWNLOADS=never`, `UV_NO_CONFIG=1`:

```sh
uv --offline --no-python-downloads --no-config --color never python find --system
uv --offline --no-python-downloads --no-config --color never pip uninstall --system --dry-run -- nonexistent-pkg
```

- `version.txt` — `uv --version` (the commit hash and date are dropped).
- `python-find.txt` — the interpreter `uv python find --system` prints: one
  absolute path, which is the realpath of the first `python3` on `PATH`. The
  recorded path is replaced by `/fixture/python-prefix/bin/python3`, the
  interpreter used by the shared pip inventory fixture (`test/fixtures/pip/21.2.4`).
- The dry-run uninstall printed `Using Python 3.9.6 environment at: <prefix>` on
  stderr and `Would make no changes` for an unknown package, and exited 0, which
  confirms `--system` and the `--` separator are accepted before the package.

The adapter reuses the pip adapter's read-only dist-info inventory for package
metadata and uses uv only to pin which interpreter `--system` selects, so
`uv pip list` / `uv pip show` are not used.
