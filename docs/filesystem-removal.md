# Filesystem removal safety

The central removal executor can represent filesystem actions for two future
manager adapters only:

- one Go-installed regular binary directly below a verified `GOBIN` root;
- one Playwright browser-revision directory directly below a verified browser
  cache root.

No manager is enabled by this infrastructure change. Adapters must first
inspect the target and copy the resulting `filesystem` descriptor into the
installation fingerprint and removal plan. The executor accepts exactly one
literal child whose path, type, device and inode match that fresh fingerprint.
It rejects the root itself, traversal, glob-like names, links, hard-linked
files, mount/device crossings, changed parents, non-private roots and every
other manager or target shape.

Removal is never delegated to a shell or `rm`. After the normal one-item TUI
confirmation and manager revalidation, the executor moves the exact child to
a random name inside the same verified root, verifies the inode again, then
removes only a pre-scanned literal tree. The scan rejects symlinks, special
files, hard-linked files, device crossings, changed entries and unbounded
size/depth. Manager revalidation must then prove the original identity absent
before history is recorded.

## Limitations

Node does not expose the full `openat(2)`/`unlinkat(2)` family needed to hold
every ancestor by file descriptor. The executor therefore requires a
canonical root owned by the current user and not writable by group or others,
and isolates the target under an unpredictable name before deleting it. If
that isolation, stable identity, or a complete safe tree scan cannot be
established, the action fails closed and remains manual-only. A failure after
deleting part of an isolated directory is reported as failed or unverified;
it is never recorded as a verified removal.

Adapters must not broaden this mechanism to project directories, shared cache
roots, arbitrary paths, multiple targets, or cleanup globs. Such cases require
manual guidance or a separate design with stronger platform primitives.
