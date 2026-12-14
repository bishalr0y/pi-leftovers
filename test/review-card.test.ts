import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { test } from "node:test";
import { buildReviewCard, formatReviewPrompt, paintReviewCard, type ReviewTheme } from "../src/review-card.ts";
import type { LeftoversList } from "../src/list.ts";
import { paintOverview, type Overview } from "../src/overview.ts";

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
  assert.match(text, /Leftovers · 1 of 1 — brew cowsay@3\.8\.4/);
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
  const screen = paintReviewCard(theme, card, ["Skip for now", "Keep", "Remove", "Stop"], 0, 72);
  const joined = screen.body.join("\n");
  assert.equal(screen.title, "Leftovers · 1 of 1");
  assert.equal(screen.danger, false);
  assert.match(joined, /<accent,bold>cowsay@3\.8\.4<\/>/);
  assert.match(joined, /<dim>Manager {5}<\/>brew/);
  assert.match(joined, /<success,bold>High/);
  assert.match(joined, /<italic>\/opt\/homebrew<\/italic>/);
  assert.match(joined, /<toolOutput>\$ brew install cowsay<\/>/);
  assert.match(joined, /<warning,bold>Remove runs this command/);
  assert.match(joined, /<warning,bold>  \/opt\/homebrew\/bin\/brew uninstall/);
  assert.match(joined, /<accent,bold>→ Skip for now<\/>/);
  assert.match(joined, /<error>  Remove<\/>/);
  const removeSelected = paintReviewCard(theme, card, ["Skip for now", "Keep", "Remove", "Stop"], 2, 72);
  assert.match(removeSelected.body.join("\n"), /<error,bold>→ Remove<\/>/);
  assert.equal(removeSelected.danger, true);
  assert.match(removeSelected.hints!, /Enter Remove/);
});

test("overview keeps the selected package visible and puts scan warnings below the rows", () => {
  const screen: Overview = {
    rows: Array.from({ length: 24 }, (_, index) => ({ label: String(index), package: `tool${index}@1.0.0`, manager: "cargo",
      state: index % 2 ? "Not verified" : "Manual only", detail: index % 2 ? "Unknown." : "Installed now. Automatic removal is off.", scope: index % 2 ? "" : "/fixture" })),
    summary: "0 ready · 24 manual", notes: ["2 saved sessions couldn’t be fully read."],
  };
  const lines = paintOverview(theme, screen, 20, 64).body.join("\n");
  assert.match(lines, /<accent,bold>› tool20@1\.0\.0.*◐ Manual/);
  assert.match(lines, /Automatic removal is off/);
  assert.ok(lines.indexOf("tool19") < lines.indexOf("2 saved sessions"));
  assert.doesNotMatch(lines, /tool0@/);
  for (const width of [18, 40, 64, 100]) {
    const first = paintOverview(theme, screen, 0, width).body;
    for (const index of screen.rows.keys()) {
      const frame = paintOverview(theme, screen, index, width).body;
      assert.equal(frame.length, first.length);
      assert.deepEqual(frame.slice(-2), first.slice(-2));
      assert.ok(frame.every((line) => stripVTControlCharacters(line.replace(/<[^>]+>/g, "")).length <= width));
      assert.doesNotMatch(frame.join("\n"), /Done/);
    }
  }
});
