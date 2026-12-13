import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, reconcile, type GitHubApi } from "../scripts/sync-readiness.ts";

const open = { number: 1, state: "open", reason: null } as const;
const completed = { ...open, state: "closed", reason: "completed" } as const;
const cancelled = { ...completed, reason: "not_planned" } as const;

test("requires both blockers to be completed and reblocks if one reopens", () => {
  assert.equal(decide([], [open, { ...open, number: 2 }]).add, "blocked");
  assert.equal(decide(["blocked"], [completed, { ...open, number: 2 }]).add, undefined);
  assert.deepEqual(decide(["blocked"], [completed, { ...completed, number: 2 }]), {
    add: "ready-for-agent", remove: ["blocked"], needsReview: [],
  });
  assert.deepEqual(decide(["ready-for-agent"], [open, { ...completed, number: 2 }]), {
    add: "blocked", remove: ["ready-for-agent"], needsReview: [],
  });
});

test("a cancelled blocker is unresolved and calls for maintainer review", () => {
  assert.deepEqual(decide(["blocked"], [cancelled, { ...completed, number: 2 }]), {
    add: undefined, remove: [], needsReview: [cancelled],
  });
});

test("maintainer, claimed, and in-review work cannot gain or retain readiness", () => {
  for (const label of ["maintainer", "in-progress", "in-review"]) {
    assert.equal(decide([label], []).add, undefined);
    assert.deepEqual(decide([label, "ready-for-agent"], []).remove, ["ready-for-agent"]);
    assert.equal(decide([label], [open]).add, "blocked");
  }
});

const repository = "example/repo";
const root = `repos/${repository}/issues`;
const row = (number: number, labels: string[], blockers = 0) => ({
  number, state: "open", labels: labels.map((name) => ({ name })),
  issue_dependencies_summary: { total_blocked_by: blockers },
});
const blockerRow = ({ number, state, reason }: typeof open | typeof completed | typeof cancelled) => ({
  number, state, state_reason: reason,
});

test("dry run uses all issue and blocker pages without writes or unrelated reads", async () => {
  const reads: string[] = [];
  const report: string[] = [];
  const api: GitHubApi = async (args) => {
    assert.deepEqual(args.slice(0, 2), ["--paginate", "--slurp"]);
    const path = args[2];
    reads.push(path);
    if (path === `${root}?state=open&per_page=100`) {
      return [[row(10, ["ready-for-agent"], 2), row(11, ["bug"])],
        [{ ...row(12, ["blocked"]), pull_request: {} }, { ...row(13, ["blocked"]), state: "closed" }, row(14, ["blocked"])]];
    }
    if (path === `${root}/10/dependencies/blocked_by?per_page=100`) return [[blockerRow(completed)], [{ ...blockerRow(open), number: 2 }]];
    if (path === `${root}/14/dependencies/blocked_by?per_page=100`) return [[]];
    assert.fail(`unexpected API call: ${path}`);
  };
  await reconcile({ repository, api, report: (line) => report.push(line) });
  assert.equal(reads.length, 3);
  assert.deepEqual(report, ["Would update #10: +blocked -ready-for-agent", "Would update #14: +ready-for-agent -blocked"]);
});

test("failed or malformed API read prevents all writes, even for earlier issues", async () => {
  for (const failure of ["api", "malformed", "incomplete", "recheck"] as const) {
    const api: GitHubApi = async ([first, , path]) => {
      assert.notEqual(first, "--method");
      if (path === `${root}?state=open&per_page=100`) {
        return [[row(10, ["blocked"]), row(11, ["blocked"], failure === "incomplete" ? 1 : 0)]];
      }
      if (first === `${root}/10`) return row(10, ["blocked"]);
      if (first === `${root}/11` || (path?.includes("/11/") && failure === "api")) throw new Error("API read failed");
      if (path?.includes("/11/") && failure === "malformed") return [[{ number: 2, state: "closed" }]];
      return [[]];
    };
    await assert.rejects(reconcile({ repository, api, apply: true }), /API read failed|invalid blocker state reason|Incomplete or changed blocker list/);
  }
});

test("apply changes only managed labels, is idempotent, and skips a freshly claimed issue", async () => {
  const labels = ["blocked", "bug"];
  const calls: string[][] = [];
  const path = `${root}/10/labels`;
  let claimed = false;
  const api: GitHubApi = async (args) => {
    if (args[2] === `${root}?state=open&per_page=100`) return [[row(10, labels)]];
    if (args[2] === `${root}/10/dependencies/blocked_by?per_page=100`) return [[]];
    if (args[0] === `${root}/10`) return row(10, claimed ? [...labels, "in-progress"] : labels);
    calls.push(args);
    if (args[1] === "POST") labels.push("ready-for-agent");
    else if (args[1] === "DELETE") labels.splice(labels.indexOf("blocked"), 1);
    else assert.fail(`unexpected API call: ${args.join(" ")}`);
  };
  const run = () => reconcile({ repository, api, apply: true, report() {} });
  claimed = true;
  await run();
  assert.deepEqual(calls, []);
  claimed = false;
  await run();
  await run();
  assert.deepEqual(calls, [["--method", "POST", path, "-f", "labels[]=ready-for-agent"],
    ["--method", "DELETE", `${path}/blocked`]]);
  assert.deepEqual(labels, ["bug", "ready-for-agent"]);
});
