import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piLeftovers from "../src/index.ts";

test("the extension exports a no-op Pi factory", () => {
  const pi = new Proxy({} as ExtensionAPI, {
    get(_target, property) {
      assert.fail(`Unexpected Pi API read: ${String(property)}`);
    },
    set(_target, property) {
      assert.fail(`Unexpected Pi API write: ${String(property)}`);
    },
  });

  assert.equal(typeof piLeftovers, "function");
  assert.equal(piLeftovers(pi), undefined);
});
