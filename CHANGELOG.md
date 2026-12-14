# Changelog

## [0.1.3] - 2026-12-14

### Added

- `/leftovers` runs in one centered floating panel from scan to close. Screens replace each other inside it, at a fixed size, with the title in the top border and key hints in the bottom border.
- The list shows each package with its manager, install date and a colored status (● Ready, ◐ Manual, ○ Unverified). The selected row has a full-width highlight in your Pi theme; when Remove is selected, the highlight turns red.
- `j`/`k` move like the arrow keys, and Page Up/Down scroll long details. A Remove that is scrolled out of view cannot be confirmed.
- After a removal, the panel returns to the list on the next row and shows the result. If a removal can't run, the package stays in the list with the reason.
- Piped and batched installs are recognized when the saved result proves them: Homebrew keg summaries, a single npm `added` summary, pip `Successfully installed name-version`, Cargo success lines and Go build metadata, each matched to the live install time. Leading `cd dir &&`, `npm add`, `GOFLAGS=-mod=mod`, Go `@latest` and a trailing `echo exit=${PIPESTATUS[0]}` are understood.
- pip removal works for user installs on macOS Command Line Tools Python.

### Fixed

- Remove was blocked with "The source session changed" for any install followed by `; echo exit=${PIPESTATUS[0]}`.
- Remove was blocked while Pi was still appending to the source session. A session that only grew is accepted; a truncated or replaced one still blocks removal.

### Changed

- New README hero rendered from the real panel.

## [0.1.2] - 2026-12-13

### Changed

- TUI review uses the Pi theme: bold package name, colored confidence, italic install path, and a highlighted Remove command.

## [0.1.1] - 2026-12-13

### Changed

- TUI review card is labeled lines (package, confidence, install path, session command, and the exact Remove action) instead of one pipe-separated blob.

## [0.1.0] - 2026-12-13

### Added

- `/leftovers list`, `/leftovers`, `/leftovers all` and `/leftovers kept`: scan historical Pi sessions for global host installs, list them with a time-based confidence rating, and remove one item at a time from the TUI after an explicit **Remove**.
- Managers: npm, pip, pipx, uv tool, uv pip `--system`, cargo, Homebrew, apt (inspect + copy-only `sudo apt remove`), Docker local images, Go binaries, Playwright revisions, and curl/wget shell installers (report-only).
- Evidence cache and decision state under the Pi agent directory; no network, no model calls, no session writes, no bulk remove, no sudo executed by the tool.
