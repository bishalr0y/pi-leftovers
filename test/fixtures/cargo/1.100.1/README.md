# cargo 1.100.1 inventory capture

Captured on macOS 26 (arm64) with cargo 1.100.1 / rustc 1.100.1 from the
default rustup toolchain binary (not the `~/.cargo/bin` rustup proxy), with an
empty `HOME` and no network. Two synthetic local crates were installed from
`--path` into a disposable `--root`: `fx-multi` (binaries `fx-one`, `fx-two`)
and `fx-single`. Nothing was downloaded and no real crates were inspected.

Sanitized: the temporary directory is replaced by `/fixture/cargo`, and each
`rustc` value in `.crates2.json` is truncated to its first line.

- `list-path.txt` — `cargo --offline --quiet --color never install --list --root <root>`
- `crates2-path.json` — `<root>/.crates2.json`

crates.io-sourced entries cannot be produced offline, so tests derive them
from these files using cargo's documented formats: list headers have no
parenthesized source (`name vX.Y.Z:`), and `.crates2.json` keys use the
source id `registry+https://github.com/rust-lang/crates.io-index`.

Uninstall was verified against a copy of the root: `cargo uninstall --root
<root> -- <name>@<version>` removes exactly that crate's binaries, and a
mismatched version is refused without removing anything.

To reproduce (offline, disposable):

```sh
T=$(mktemp -d); export CARGO_HOME="$T/home"; TC=~/.rustup/toolchains/<default>/bin
for c in fx-multi fx-single; do cargo new --vcs none "$T/$c"; done  # then add src/bin/*.rs as above
cargo install --offline --path "$T/fx-multi" --root "$T/root"
(cd "$(mktemp -d)" && env -i PATH="$TC" HOME="$PWD" "$TC/cargo" --offline --quiet --color never install --list --root "$T/root")
```
