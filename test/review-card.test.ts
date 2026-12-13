import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReviewCard, formatReviewPrompt, paintReviewCard, type ReviewTheme } from "../src/review-card.ts";
import type { LeftoversList } from "../src/list.ts";

const theme: ReviewTheme = {
  fg(color, text) { return `<${color}>${text}</>`; },
  style(text, options) {
    const marks = [options.fg, options.bold && "bold", options.italic && "italic"].filter(Boolean).join(",");
    return `<${marks}>${text}</>`;
  },
  bold(text) { return `<bold>${text}</bold>`; },
  italic(text) { return `<italic>${text}</italic>`; },
};

const candidate = {
  confidence: "high",
  visibility: "visible",
  reason: "Observed mtime is within 30 minutes of the recorded command.",
  removal: { eligible: true, reasons: [] },
  identity: { manager: "brew", scope: "/opt/homebrew", normalizedName: "cowsay" },
  evidence: {
    manager: "brew",
    normalizedName: "cowsay",
    requestedVersion: "3.8.4",
    source: { project: "playground", timestamp: Date.parse("2026-12-13T15:12:23.863Z") },
  },
  inspection: { status: "installed", fingerprint: { version: "3.8.4" } },
} as unknown as LeftoversList["candidates"][number];

test("plain prompt stays labeled lines without ANSI", () => {
  const card = buildReviewCard(candidate, 1, 1, {
    source: "brew install cowsay",
    action: "/opt/homebrew/bin/brew uninstall --formula --quiet -- cowsay",
    actionKind: "argv",
  });
  const text = formatReviewPrompt(card);
  assert.match(text, /Leftovers 1 of 1 — brew cowsay@3\.8\.4/);
  assert.match(text, /What the agent ran:\n  brew install cowsay/);
  assert.match(text, /If you choose Remove, this exact command will run \(no shell\):\n  \/opt\/homebrew\/bin\/brew uninstall/);
  assert.doesNotMatch(text, /\x1b|<\w+>/);
});

test("themed card bolds the package, colors confidence, and highlights Remove", () => {
  const card = buildReviewCard(candidate, 1, 1, {
    source: "brew install cowsay",
    action: "/opt/homebrew/bin/brew uninstall --formula --quiet -- cowsay",
    actionKind: "argv",
  });
  const lines = paintReviewCard(theme, card, ["Skip for now", "Keep", "Remove", "Stop"], 0, 72);
  const joined = lines.join("\n");
  assert.match(joined, /<dim>Leftovers 1 of 1<\/>/);
  assert.match(joined, /<accent,bold>brew cowsay@3\.8\.4<\/>/);
  assert.match(joined, /<success,bold>High/);
  assert.match(joined, /<italic>\/opt\/homebrew<\/italic>/);
  assert.match(joined, /<toolOutput>  brew install cowsay<\/>/);
  assert.match(joined, /<warning,bold>If you choose Remove/);
  assert.match(joined, /<warning,bold>  \/opt\/homebrew\/bin\/brew uninstall/);
  assert.match(joined, /<accent,bold>→ Skip for now<\/>/);
  assert.match(joined, /<error>Remove<\/>/);
  const removeSelected = paintReviewCard(theme, card, ["Skip for now", "Keep", "Remove", "Stop"], 2, 72).join("\n");
  assert.match(removeSelected, /<error,bold>→ Remove<\/>/);
});
