# npm 11.20.0 inventory capture

Captured with npm 11.20.0 on macOS from a disposable prefix containing only two
hand-written manifests. No packages were installed or removed. The sole
redaction in the CLI output is the temporary prefix in `root.txt`, replaced by
`/fixture/npm-prefix`. Names and versions are synthetic.

To reproduce with a trusted npm and Node on PATH:

```sh
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cd "$scratch"
prefix="$(pwd -P)/scope"
mkdir -p "$prefix/lib/node_modules/@fixture/tool" "$prefix/lib/node_modules/plain"
printf '%s\n' '{"name":"@fixture/tool","version":"1.2.3"}' > "$prefix/lib/node_modules/@fixture/tool/package.json"
printf '%s\n' '{"name":"plain","version":"2.0.0"}' > "$prefix/lib/node_modules/plain/package.json"
npm --version
npm_probe() {
  HOME="$(pwd -P)" CI=true NO_UPDATE_NOTIFIER=1 npm --global --offline --ignore-scripts \
    --no-audit --no-fund --no-update-notifier --logs-max=0 --loglevel=silent \
    --userconfig=/dev/null --globalconfig=./.pi-leftovers-global-npmrc --prefix="$prefix" "$@"
}
npm_probe root
npm_probe ls --depth=0 --json
npm_probe ls --depth=0 --json -- @fixture/tool
```
