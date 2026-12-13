# pipx 1.11.1 `list --json` capture

Captured on macOS (Darwin arm64) with pipx 1.11.1 (`pipx --version` → `1.11.1`)
running on the system Python 3.9.6, inside a throwaway directory. pipx was
installed into a temporary virtualenv (`python3 -m venv "$T/v" && "$T/v/bin/pip" install pipx`),
never globally, and the directory was deleted afterwards.

Synthetic-by-construction environments (public, tiny PyPI packages installed
only into that disposable home; none of the author's own tools):

```sh
export HOME="$T/home" PIPX_HOME="$T/pipx-home" PIPX_BIN_DIR="$T/bin" PIPX_MAN_DIR="$T/man"
pipx install pycowsay
pipx install --suffix @2 pycowsay
pipx install cowsay
pipx inject cowsay pycowsay      # makes `cowsay` an environment with an injected package
pipx list --json > list.json
```

`list.json` is that output with the temporary directory replaced by
`/fixture/pipx-home`, `/fixture/pipx-bin`, `/fixture/pipx-man` and `/fixture/tmp`;
no user or host name was present. pipx 1.11.1 does not print venv directory paths
or timestamps, so the adapter combines this listing with `lstat` of
`<PIPX_HOME>/venvs/<name>`; tests replay the listing against disposable
directories of the same names.

Limitation: only one Python interpreter was available, so the "multiple Python
versions" test edits `python_version` in the recorded document rather than
using a second capture.
