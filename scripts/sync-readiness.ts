import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const blocked = "blocked";
const ready = "ready-for-agent";
const protectedLabels = ["maintainer", "in-progress", "in-review"];
const trackedLabels = new Set([blocked, ready, ...protectedLabels]);

type ReadinessLabel = typeof blocked | typeof ready;
type Issue = { number: number; open: boolean; pr: boolean; labels: string[]; dependencies: unknown };
type Blocker = { number: number; state: "open" | "closed"; reason: string | null };
export type GitHubApi = (args: string[]) => Promise<unknown>;

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a GitHub API object");
  }
  return value as Record<string, unknown>;
}

function items(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected a GitHub API array");
  return value;
}

function issueNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("Invalid GitHub issue number");
  }
  return value;
}

function issue(value: unknown): Issue {
  const row = object(value);
  if (row.state !== "open" && row.state !== "closed") throw new Error("Invalid issue state");
  return {
    number: issueNumber(row.number),
    open: row.state === "open",
    pr: "pull_request" in row,
    dependencies: row.issue_dependencies_summary,
    labels: items(row.labels).map((label) => {
      const { name } = object(label);
      if (typeof name !== "string") throw new Error("Invalid issue label");
      return name;
    }),
  };
}

function blockerCount(row: Issue): number {
  const { total_blocked_by: count } = object(row.dependencies);
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new Error(`Missing or invalid blocker count for #${row.number}`);
  }
  return count;
}

function blocker(value: unknown): Blocker {
  const row = object(value);
  if (row.state !== "open" && row.state !== "closed") throw new Error("Invalid blocker state");
  if (row.state_reason !== null && typeof row.state_reason !== "string") {
    throw new Error("Missing or invalid blocker state reason");
  }
  return { number: issueNumber(row.number), state: row.state, reason: row.state_reason };
}

export function decide(labels: string[], blockers: Blocker[]) {
  const unresolved = blockers.some(({ state, reason }) => state !== "closed" || reason !== "completed");
  const held = protectedLabels.some((label) => labels.includes(label));
  const desired = unresolved ? blocked : held ? undefined : ready;
  const managed: ReadinessLabel[] = [blocked, ready];
  return {
    add: desired && !labels.includes(desired) ? desired : undefined,
    remove: managed.filter((label) => label !== desired && labels.includes(label)),
    needsReview: blockers.filter(({ state, reason }) => state === "closed" && reason !== "completed"),
  };
}

function tracked(row: Issue): boolean {
  return row.open && !row.pr && row.labels.some((label) => trackedLabels.has(label));
}

export async function reconcile({
  api, repository, apply = false, report = console.log,
}: { api: GitHubApi; repository: string; apply?: boolean; report?: (line: string) => void }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || repository.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Expected a GitHub repository in owner/name form");
  }
  const root = `repos/${repository}/issues`;
  async function paginated(path: string): Promise<unknown[]> {
    const pages = items(await api(["--paginate", "--slurp", path]));
    if (pages.length === 0) throw new Error(`Missing paginated response for ${path}`);
    return pages.flatMap(items);
  }

  // Read and validate every relevant page before allowing any writes.
  const rows = (await paginated(`${root}?state=open&per_page=100`)).map(issue).filter(tracked);
  const changes: { row: Issue; delta: ReturnType<typeof decide> }[] = [];
  for (const row of rows) {
    const blockers = (await paginated(`${root}/${row.number}/dependencies/blocked_by?per_page=100`)).map(blocker);
    if (blockers.length !== blockerCount(row)) {
      throw new Error(`Incomplete or changed blocker list for #${row.number}`);
    }
    changes.push({ row, delta: decide(row.labels, blockers) });
  }

  const pending = changes.filter(({ delta }) => delta.add || delta.remove.length);
  // Re-read labels before applying any changes so an already claimed or closed
  // ticket is skipped. GitHub does not offer an atomic compare-and-set for labels.
  const fresh = new Map<number, Issue>();
  if (apply) {
    for (const { row } of pending) {
      const current = issue(await api([`${root}/${row.number}`]));
      if (current.number !== row.number) throw new Error("Mismatched issue in label recheck");
      if (tracked(current) && blockerCount(current) !== blockerCount(row)) {
        throw new Error(`Blocker count changed for #${row.number}`);
      }
      fresh.set(row.number, current);
    }
  }

  for (const { row, delta } of changes) {
    if (delta.needsReview.length) {
      report(`#${row.number}: maintainer review needed for ${delta.needsReview.length} blocker(s) closed without completion`);
    }
    if (!delta.add && !delta.remove.length) continue;
    const path = `${root}/${row.number}/labels`;
    const operations = [delta.add && `+${delta.add}`, ...delta.remove.map((label) => `-${label}`)].filter(Boolean);
    if (apply) {
      const current = fresh.get(row.number)!;
      const managedLabels = (entry: Issue) => entry.labels.filter((label) => trackedLabels.has(label)).sort().join(",");
      if (!tracked(current) || managedLabels(current) !== managedLabels(row)) {
        report(`#${row.number}: skipped; state or workflow labels changed`);
        continue;
      }
      // Add first to preserve the tracking label if a write fails partway through.
      if (delta.add) await api(["--method", "POST", path, "-f", `labels[]=${delta.add}`]);
      for (const label of delta.remove) await api(["--method", "DELETE", `${path}/${label}`]);
    }
    report(`${apply ? "Updated" : "Would update"} #${row.number}: ${operations.join(" ")}`);
  }
  if (!pending.length) report("No readiness label changes needed");
}

if (import.meta.main) {
  try {
    const [repository = "", mode = "--dry-run", ...extra] = process.argv.slice(2);
    if (extra.length || !["--apply", "--dry-run"].includes(mode)) {
      throw new Error("Usage: node scripts/sync-readiness.ts owner/repo [--dry-run|--apply]");
    }
    await reconcile({
      repository,
      apply: mode === "--apply",
      async api(args) {
        const { stdout } = await exec("gh", ["api", "--hostname", "github.com", ...args], { maxBuffer: 16 * 1024 * 1024 });
        return stdout.trim() ? JSON.parse(stdout) : undefined;
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
