# Maintainer runbook: issue readiness

The **Issue readiness** workflow reconciles native GitHub issue dependencies
on issue events and every six hours. Dependency edits may not trigger an event.
Run the workflow manually from the default branch to reconcile sooner. Leave
**dry run** checked to preview changes in the log without editing labels.
Locally, with an authenticated GitHub CLI and Node 22.19.0 or newer, run:

```sh
node scripts/sync-readiness.ts bishalr0y/pi-leftovers --dry-run
```

Only open issues with a backlog label (`blocked`, `ready-for-agent`,
`maintainer`, `in-progress`, or `in-review`) are tracked. To opt a new issue
in, apply `blocked`; use `maintainer` for work an agent must not take.
Configure all prerequisites as native **Blocked by** links, not just text in
the issue body. The reconciler checks that the paginated dependency list
matches GitHub's reported total, and stops on a mismatch. Keep blockers visible
to the workflow token; use a visible tracking issue for private prerequisites.

- **Claim:** verify there are no unresolved blockers or maintainer/claim/review
  labels, then replace `ready-for-agent` with `in-progress` before starting.
- **Open a PR:** add `Closes #N` targeting the default branch and replace
  `in-progress` with `in-review`.
- **Merge:** verify GitHub closed the issue as completed. Reconciliation will
  release eligible dependents once all their blockers are completed.
- **Abandon a claim:** remove `in-progress` or `in-review` and retain or add
  `blocked` so the issue remains tracked. Reconciliation will reassess it.
- **Cancel an issue:** close it as not planned. Dependents stay blocked;
  a maintainer must review and remove or replace the dependency if appropriate.
  Do not mark cancelled work completed just to release dependents.

API errors or invalid responses stop reconciliation before any label write.
If a write fails partway through, fix the error and rerun; reconciliation is
idempotent. The script checks for changed workflow labels before writing, but
GitHub label updates are not atomic with a manual claim or dependency edit.
After such a race, rerun reconciliation and check the issue before claiming it.
