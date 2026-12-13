# Playwright 1.65.1 browser cache layout

Captured read-only on macOS arm64 from an existing local cache created by
playwright-core 1.65.1 (no `npx`, no browser download, nothing modified).
`layout-macos.txt` is `find . -maxdepth 2 | sort` of `~/Library/Caches/ms-playwright`
(output cut to the cache root, each revision's marker files and first entries).
`link-file.txt` is the contents of the single file in `.links/`, with the
user's project path replaced by `/fixture/project`. Hashes are Playwright's own.

Capture (read-only):

```sh
cd ~/Library/Caches/ms-playwright
find . -maxdepth 2 | sort
cat .links/*
find chromium-*/ webkit-*/ -type l | wc -l   # symlinks inside revisions
```

## Observed layout and assumptions

- One directory per browser revision directly inside the cache root:
  `chromium-1255`, `chromium_headless_shell-1255`, `ffmpeg-1013`,
  `firefox-1572`, `webkit-2388`. The CLI name `chromium-headless-shell` is the
  directory prefix `chromium_headless_shell`; the number is the revision.
- Each completed revision has an `INSTALLATION_COMPLETE` marker (and normally
  `DEPENDENCIES_VALIDATED`). Without it the revision is treated as incomplete.
- `.links/` holds one regular file per client project whose Playwright
  installed or used this cache; the content is that client's `playwright-core`
  path. This is the only client marker Playwright writes. The adapter treats
  two or more files, or any non-regular entry, as "shared" and a symlinked
  `.links` as linked. Older Playwright versions (before client links existed)
  leave no marker, so a single marker cannot prove nobody else uses a revision;
  the adapter only claims "no evidence of sharing".
- On macOS the real `chromium-*` (5 symlinks) and `webkit-*` (40) revisions
  contain symlinks inside app bundles. The central filesystem executor
  rejects symlinks, so the adapter reports those revisions as linked and
  manual. Only symlink-free revisions (for example `firefox`, `ffmpeg`,
  `chromium_headless_shell`) can be offered for removal.
- Any other entry in the cache root marks the cache mixed (all manual).
- The synthetic trees in the tests reproduce this layout in temporary
  directories only; the live cache is never touched by tests.
