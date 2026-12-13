# Changelog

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
