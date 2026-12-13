# Decision state

`<agentDir>/leftovers/state.json` stores explicit keeps and verified removal
history. It is separate from the disposable `leftovers/cache` directory.
A keep matches only its exact manager, scope and package name, and lasts
until explicitly cleared. Removal history does not hide a later reinstall.
The store accepts a removal record only after a successful exit and an
inspection confirming absence for the same identity.

Decision records contain timestamps and hashed session and call references,
not shell commands, output, or credentials. Files and directories are private
and changes are serialized before an atomic replacement.

## Recovery

If the state is corrupt, unsupported, or has unsafe permissions, the store
returns a warning and disables destructive review. Restore a trusted copy
rather than clearing the file or interpreting it as empty.

If a writer was interrupted, its temporary file is not used as state. A stale
`leftovers/.state.lock` directory also disables destructive review. Close all
Pi processes using that agent directory and verify no other writer is active
before removing **only that empty lock directory**. The committed `state.json`
should be left intact. A finished write removes its own lock automatically.
