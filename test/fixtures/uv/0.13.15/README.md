# uv 0.13.15 inventory capture

Captured on macOS (arm64) with uv 0.13.15 (`uv --version` is in `version.txt`),
installed with pip into a throwaway virtual environment that was deleted
afterwards. `UV_TOOL_DIR`, `UV_TOOL_BIN_DIR`, `HOME`, `XDG_DATA_HOME` and
`UV_CACHE_DIR` pointed into one temporary directory, also deleted. Nothing was
installed globally.

Two tiny public tools were installed into that disposable home with
`uv tool install --python /usr/bin/python3 black==24.10.0` (executables `black`
and `blackd`, so it covers multiple executables) and
`uv tool install --python /usr/bin/python3 pycowsay`. A second `pycowsay`
install with `--with six` printed `pycowsay v0.0.0.2 [with: six]` only under
`--show-with`, which the adapter never passes. `--from pycowsay==0.0.0.2 cowsay`
was refused by uv ("Package name ... provided with `--from` does not match"),
so the adapter treats a `--from` requirement naming a different package as no
evidence.

Sanitized: the temporary directory is replaced by `/fixture/uv`. No user
names, host names or timestamps appear in the files.

- `tool-list.txt` — `uv --offline --no-python-downloads --no-config --color never tool list`
- `tool-dir.txt` — `... tool dir`
- `tool-bin-dir.txt` — `... tool dir --bin`

Run with an empty environment except `PATH`, `HOME` (empty directory),
`UV_TOOL_DIR`, `UV_TOOL_BIN_DIR`, `UV_OFFLINE=1`, `UV_PYTHON_DOWNLOADS=never`
and `UV_NO_CONFIG=1`:

```sh
T=$(mktemp -d); python3 -m venv "$T/v" && "$T/v/bin/pip" install uv
export UV_TOOL_DIR="$T/tools" UV_TOOL_BIN_DIR="$T/bin" HOME="$T/home" UV_CACHE_DIR="$T/cache"
"$T/v/bin/uv" tool install --python /usr/bin/python3 black==24.10.0
"$T/v/bin/uv" tool install --python /usr/bin/python3 pycowsay
env -i PATH=/usr/bin:/bin HOME="$(mktemp -d)" UV_TOOL_DIR="$UV_TOOL_DIR" UV_TOOL_BIN_DIR="$UV_TOOL_BIN_DIR" \
  "$T/v/bin/uv" --offline --no-python-downloads --no-config --color never tool list
rm -rf "$T"
```

`uv tool uninstall --offline --no-config --color never -- <name>` accepts the
`--` separator; an unknown name exits 2 ("`<name>` is not installed").
