# pip 21.2.4 / Python 3.9.6 inventory capture

Captured on macOS (x86_64) with the system Python 3.9.6 and pip 21.2.4,
offline. Two synthetic `.dist-info` directories (`fx-alpha` and `fx.beta`)
were created in disposable system- and user-scheme directories; no package was
downloaded, imported, installed into the live interpreter, or removed.

`inventory.json` is the output shape of the fixed `pip.inventory` Python script.
Temporary paths were replaced with `/fixture/python-prefix` and
`/fixture/python-user`; filesystem identity fields and mtimes were replaced with
stable fixture values. The capture command was:

```sh
cd "$(mktemp -d)"
env -i PATH=/usr/bin:/bin HOME="$PWD/home" \
  /usr/bin/python3 -I -S -c '<pipInventoryScript>' > inventory.json
```

The synthetic metadata directories contained only minimal `METADATA` files
with `Name:` and `Version:` headers. Tests replay this sanitized output through
fake probes and use a disposable fake interpreter for uninstall verification.
