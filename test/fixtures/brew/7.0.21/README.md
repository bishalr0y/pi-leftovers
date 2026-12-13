# Homebrew 7.0.21 inventory capture

Captured on macOS (arm64) with Homebrew 7.0.21. Inventory for this adapter is
local receipt data under a prefix: `INSTALL_RECEIPT.json` in each Cellar keg
and Caskroom metadata. `brew --prefix` is the only Homebrew command used as a
probe; `brew list` / `brew info` are not used because they download the
Homebrew API unless `HOMEBREW_NO_AUTO_UPDATE` is set.

These files are sanitized copies of that on-disk schema with synthetic names
(`fx-a`, `fx-b`, `fx-cask`). No real formulae or casks were inspected, and
nothing was uninstalled. Paths are `/fixture/brew-prefix`. Timestamps are
fixed unix seconds from the receipt `time` field.

- `prefix.txt` — `brew --prefix`
- `formula-receipt.json` — `Cellar/<formula>/<version>/INSTALL_RECEIPT.json`
- `cask-receipt.json` — `Caskroom/<cask>/.metadata/INSTALL_RECEIPT.json`
  (includes `uninstall` / `zap` artifacts; those casks stay manual-only)

To reproduce the prefix probe (read-only):

```sh
env -i PATH="$(brew --prefix)/bin" HOME="$(mktemp -d)" LANG=C CI=true \
  HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_ANALYTICS=1 HOMEBREW_NO_GITHUB_API=1 \
  brew --prefix
```
