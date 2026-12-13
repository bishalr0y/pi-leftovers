# pi-leftovers

pi-leftovers is a planned Pi extension for reviewing global packages and tools the agent installed. It will find install commands in historical Pi sessions so you can see what the agent installed and decide what to keep.

The package currently contains a no-op extension. It does not read sessions, register commands, or remove anything.

## Development

Use Linux or macOS with Node.js 22.19.0 or later. The scaffold targets Pi 1.10.0, pinned as the development SDK; Pi supplies the SDK at runtime.

```sh
npm ci
npm run check        # typecheck and run all tests
npm pack --dry-run   # inspect package contents without publishing
```

For a focused test run, pass a file or a name filter to Node's test runner:

```sh
npm test -- test/index.test.ts
npm test -- --test-name-pattern='no-op Pi factory'
```
