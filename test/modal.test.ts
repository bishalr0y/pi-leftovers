import assert from "node:assert/strict";
import { test } from "node:test";
import { openModal } from "../src/modal.ts";
import { host, tick } from "./fixtures/modal-host.ts";

const list = (length: number) => (_: unknown, selected: number) => [
  ...Array.from({ length }, (_, i) => `line ${i}`),
  ...["a", "b"].map((choice, index) => (selected === index ? "→ " : "  ") + choice),
];

test("scanning is a cancellable status inside the panel", async () => {
  const h = host();
  const modal = openModal(h.ui);
  const controller = new AbortController();
  const scan = modal.busy("Checking saved Pi sessions…", async () => {
    await new Promise((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason)));
  }, () => controller.abort());
  await tick();
  assert.match(h.text(), /Checking saved Pi sessions/);
  const rejected = assert.rejects(scan, { name: "AbortError" });
  await h.press("cancel");
  await rejected;
  modal.close();
  await tick();
  assert.ok(h.closed);
});

test("one overlay hosts every screen, at one fixed size, and j/k move like arrows", async () => {
  const h = host();
  const modal = openModal(h.ui);
  const sizes: string[] = [];
  for (const length of [2, 30]) {
    const choice = modal.choose(["a", "b"], list(length));
    await tick();
    sizes.push(h.size());
    await h.press("j");
    assert.match(h.text(), /→ b/);
    await h.press("k");
    assert.match(h.text(), /→ a/);
    await h.press("j");
    sizes.push(h.size());
    await h.press("confirm");
    assert.equal(await choice, "b");
    // Between screens the last frame stays up instead of an empty panel.
    assert.match(h.text(), /→ b/);
  }
  const work = modal.busy("Removing b…", async () => { await tick(); sizes.push(h.size()); return 1; });
  assert.equal(await work, 1);
  assert.equal(new Set(sizes).size, 1, sizes.join(", "));
  assert.equal(h.overlays, 1);
  assert.equal(h.closed, false);
  modal.close();
  await tick();
  assert.ok(h.closed);
});

test("a long screen scrolls inside the panel and cannot confirm an off-screen Remove", async () => {
  const h = host();
  const modal = openModal(h.ui);
  const choices = ["Skip", "Remove"];
  const answer = modal.choose(choices, (_, selected) => ["Package first", ...Array.from({ length: 18 }, (_, i) => `command line ${i}`),
    ...choices.map((choice, index) => (selected === index ? "→ " : "  ") + choice)]);
  await tick();
  const draw = () => {
    assert.equal(h.size(42), "10x42");
    return h.text(42);
  };
  assert.match(draw(), /Package first/);
  await h.press("pageDown");
  assert.match(draw(), /command line 10/);
  await h.press("down");
  assert.match(draw(), /→ Remove/);
  // Scroll Remove out of view: Enter only brings it back, it does not run it.
  await h.press("pageUp");
  assert.doesNotMatch(draw(), /→ Remove/);
  let settled = false;
  void answer.then(() => { settled = true; });
  await h.press("confirm");
  assert.equal(settled, false);
  assert.match(draw(), /→ Remove/);
  await h.press("cancel");
  assert.equal(await answer, undefined);
  modal.close();
});

test("closing the panel releases a pending screen", async () => {
  const h = host();
  const modal = openModal(h.ui);
  const answer = modal.choose(["a"], list(1));
  await tick();
  modal.close();
  assert.equal(await answer, undefined);
  assert.equal(await modal.choose(["a"], list(1)), undefined);
});
