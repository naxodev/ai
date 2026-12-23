# Artifacts

## Layout

```text
.apnea/                          # runtime; ignore in VCS
  config.json                    # optional project role→profile bindings only
  state.json                     # step, phase index, rounds, required rework target, slug
  runs/<run-id>/                  # UUID persisted in state.json for every new run
    tasks/
      <dispatch-id>.md           # human/agent-readable task payload
    artifacts/
      plan.md                    # current draft
      approved-plan.md           # exact plan accepted by the reviewer
      plan-review/
        round-1.md
      phase-01/
        round-1/
          phase-package.md
          coder-result.md
          review-<uuid>/
            code-review.md
            verify.log           # written by workflow_commit_phase
      phase-02/
        ...
      pr-description.md
```

Package-owned briefs live in the installed package (`briefs/`), not under `.apnea/`.

The task and artifact entries above are relative to `runs/<run-id>/`. Legacy active runs without
`run_id` retain `.apnea/tasks/` and `.apnea/artifacts/`. Resume does not migrate their paths.
Abandon retains this evidence in place and archives exact state bytes with an audit record.
Restart always allocates a new namespace, including when the goal and slug match the old run.
See [abandon confirmation](../../README.md#abandon-confirmation) for termination and commit recovery requirements.

Persisted artifact references in `state.json` must be repository-relative paths below `.apnea/`.
Absolute paths and paths containing NULs, empty, `.`, `..`, or backslash components are corrupt
state. State and artifacts must be regular UTF-8 files no larger than 1 MiB.

## Completed runs

A confirmed `finish` archives the exact final state at `.apnea/state.json.completed.<time-ms>.<uuid>` with an adjacent audit file. The state records each completed phase’s commit ID and verification log path in the same write that advances the phase. The tasks, PR description and logs remain in their run directory. Finish binds the confirmation token to the state, PR description and recorded logs. Restore missing evidence before confirming. History checks the description and file metadata without reading log contents.

## Front-matter schema

Write the header and a nonempty body to a temporary file next to the target. Rename the complete file into place. A header alone is incomplete. Put explanations in the body because inline comments become part of the field value.

Required on every role-produced artifact:

| Field    | Values                  |
| -------- | ----------------------- |
| `status` | `done` (v1; no partial) |

Plans can include `phase_count`, a positive integer. Apnea copies the reviewed bytes into `approved-plan.md`. Downstream tasks use this snapshot and verify its digest before dispatch. Apnea uses the accepted count to recommend `apnea commit --done` for the last phase. With no count, it asks which commit to run. Resuming a prepared commit always reuses its saved decision.

Review artifacts also require:

| Field     | Values                           |
| --------- | -------------------------------- |
| `verdict` | `APPROVED` \| `CHANGES_REQUIRED` |

Code-review artifacts with `CHANGES_REQUIRED` may also declare:

| Field    | Values                    |
| -------- | ------------------------- |
| `rework` | `code` \| `phase_package` |

Missing `rework` means `code`, preserving existing review artifacts. `phase_package` returns the run to phase packaging. The revised package is written under the next `round-N` directory, so the rejected package and review remain available.

Optional:

| Field  | Values                                           |
| ------ | ------------------------------------------------ |
| `nits` | freeform markdown string; ignored by commit gate |

Non-review artifacts (plan, phase package, coder result, pr-description): `status: done` only; no `verdict`.

## Phase verification

New runs set `verify_format` to `section`. The phase package must contain one `## Verify commands` heading and at least one nonempty fenced script in that section. Use `sh`, `bash` or `shell`. Start each fence at the left margin. Nested fences and competing verification sections require repair. Use level-three headings for groups of checks. Standalone bold dividers between scripts are ambiguous and require repair. Put examples and setup instructions in other level-two sections. Apnea checks the format before coding and lists the selected scripts in the coder and reviewer tasks. An invalid package stays pending for repair. See the [planner example](../../briefs/planner.md#phase-package-phase-packagemd).

Existing runs without this field retain their original parser. Without a recognized heading, it chooses the final shell block or parses unfenced legacy commands.

## Clear-before-dispatch

For a given target path, `dispatch_role` deletes or renames away any existing file at that path before sending the pointer so absence means “not done.”

On rework after CHANGES_REQUIRED, the **round number increases** and the path changes (`round-2/...`), so history is preserved.

Each new code review has a unique directory. A late write to a superseded review cannot approve a later revision. Existing pending reviews directly under `round-N/` keep their original paths.

On crash redelivery, `dispatch_role` requires `redeliver=true`, matching pending ownership, and proof that any recorded pane is dead. It clears and reuses the same path without advancing the round. If review inputs changed or a legacy review has no recorded inputs, Apnea assigns a fresh review path within that round. A refused review remains invalid after a restart. Its replacement still requires the usual worker checks. Manual/no-Herdr ownership requires an explicit operator request because no pane can provide liveness evidence.

`state.json.pending_delivery` records whether pending ownership crossed a `manual` or `interactive` delivery boundary. Dispatch persists `interactive` before calling `runInteractivePrompt`. The Herdr adapter then requires a successful ownership save with the acquired pane identity before starting the harness or sending the task prompt. Interruption retains that ownership for recovery. Submission and acceptance-query failures preserve the task and pending Artifact because delivery may have occurred. Proven pre-delivery failures restore the prior state. Legacy or interrupted acquisition can still leave a null pane identity; redelivery refuses that ambiguous state. Completion clears the mode with every other pending field, and rollback restores the prior mode.

Version-1 state lacks this mode. A recorded pending pane safely migrates to `interactive`; a null pane cannot distinguish manual work from an accepted interactive prompt whose final save failed. It migrates to null and redelivery fails closed instead of guessing.

Before checking pane liveness or renaming the artifact, redelivery reads the pending path and applies the complete `workflow_wait` acceptance boundary: completeness, rework legality, frontmatter schema decoding, and state transition. An accepted artifact refuses redelivery with an explicit `workflow_wait` next step and remains unchanged. A missing review verdict leaves the artifact incomplete. An invalid verdict or illegal rework field reports a repairable error. Both cases allow normal redelivery checks.

## Persisted rework ownership

After a review rejects work, `state.json.required_rework` names the exact next target: `plan`, `code`, or `phase_package`. Dispatch consumes this marker only when it saves pending ownership. Refusals and launch rollback preserve it. A recovered same-round dispatch sees a cleared marker and does not advance the round again.

Version-1 state without this field migrates package rework only from `phase_package_rework: true`. Planning state and coding state with `current_code_review` are ambiguous: either may be initial work after a completed prior stage. Only an explicit, matching deprecated assertion (`kind=plan` or `kind=code` with `rework=true`) converts that legacy ambiguity into one authoritative rework dispatch. Omitted assertions remain ordinary work. A matching coder dispatch already pending is not ambiguous and never re-arms code rework.

## Review allowances

A human reset renews the allowance for the named review gate. It records the current round in `review_resets` and leaves the artifact numbers alone. For example, a reset after round 3 lets rework address round 3 and request review 4. Repeating the same reset does not accumulate extra rounds.

## Human markers (optional)

Roles may print `PLAN_READY`, `VERDICT: APPROVED`, etc. for humans. Tools must not depend on them.
