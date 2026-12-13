import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piLeftovers from "../src/index.ts";

test("the extension registers only the leftovers slash command and does no startup work", () => {
  const names: string[] = [];
  const pi = new Proxy({
    registerCommand(name: string) { names.push(name); },
  } as unknown as ExtensionAPI, {
    get(target, property) {
      if (property !== "registerCommand") assert.fail(`Unexpected Pi API read: ${String(property)}`);
      return target.registerCommand;
    },
    set(_target, property) { assert.fail(`Unexpected Pi API write: ${String(property)}`); },
  });
  assert.equal(piLeftovers(pi), undefined);
  assert.deepEqual(names, ["leftovers"]);
});
