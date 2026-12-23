# Protocol overview

## Roles

| Role             | Mode                         | Default job                                |
| ---------------- | ---------------------------- | ------------------------------------------ |
| **orchestrator** | interactive (Pi; tools only) | Drive the loop; no product code            |
| **planner**      | interactive TUI              | Plan, phase packages, final PR description |
| **reviewer**     | interactive TUI              | Plan review + code review                  |
| **coder**        | interactive TUI              | Implement current phase package only       |

All worker roles open a **live harness TUI** in a Herdr pane (Claude / Pi / Codex / …). Dispatch never uses oneshot (`-p` / print) — that dumps shell output and is not watchable. Profiles must provide `cmd_interactive` for every role.

## State machine (`state.json.step`)

```text
start
  → planning
  → plan_review
  → phase_packaging
  → coding
  → code_review
  → committing
  → (phase_packaging | finishing)
  → finishing          # planner writes pr-description
  → done
```

Illegal tool calls refuse with the legal next call named in the error.

## Tools

| Tool                    | Purpose                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `workflow_start`        | Resolve config; clean-tree check (unless allow-dirty / resume); create git branch or prepare jj; label panes; write state |
| `dispatch_role`         | Write task file; claim pending ownership; consume persisted rework; open live harness TUI and submit a short pointer      |
| `workflow_wait`         | Wait for artifact front-matter; treat agent-status as liveness only                                                       |
| `workflow_commit_phase` | Require APPROVED + verify commands (log to `verify.log`) + VCS backend; advance phase                                     |
| `workflow_status`       | **Read-only** snapshot                                                                                                    |

Cap reset (`reset-rounds`) is not a Pi tool at all — it exists only as `apnea reset-rounds`
(CLI) and `/apnea reset-rounds` (slash command), both human-only. See [ADR 0002](../adr/0002-orchestrator-authority.md).

## Dispatch pointer (all harnesses)

Short message only, e.g.:

```text
You are the reviewer.
Read brief: <package>/briefs/reviewer.md
Read task: .apnea/runs/<run-id>/tasks/<id>.md
Write artifact exactly at: .apnea/runs/<run-id>/artifacts/phase-03/round-2/code-review.md
Follow the brief. Do not invent paths.
```

## Completion

Write a complete artifact with a header and a nonempty body. For example, a reviewer can approve the work with this file.

```yaml
---
status: done
verdict: APPROVED
---
The checks pass and the change matches the phase package.
```

Use the [reviewer brief](../../briefs/reviewer.md) for requests to revise code or the phase package. Copy one example and replace the body with your findings. The parser treats inline comments as part of the value.

Pane markers are human decoration. Herdr `agent_status` is liveness (dead pane without artifact → escalate).

## Rework

- **All roles:** live follow-up on the same pane when the harness is still idle; if pane missing or busy → new pane + cold TUI launch, then pointer.
- Pointer always includes prior artifact paths for context.
- `workflow_wait` records the exact required target (`plan`, `code`, or `phase_package`) after `CHANGES_REQUIRED`.
- `dispatch_role` derives round advancement only from that persisted target and consumes it when pending ownership is saved.
- The deprecated `rework` dispatch parameter remains an assertion through 0.2.x. It grants authority only when migrating ambiguous version-1 planning or coding state.
- Round increments **only** when the required target is dispatched on the same (phase, gate).
- Crash / timeout / resume: after proving the prior pane is dead, explicitly dispatch the same kind with `redeliver=true`. It validates the pending kind, role, phase and round. If the reviewed inputs changed, it assigns a fresh review file. Other retries keep their existing target. The round stays the same. A live or ambiguous pane refuses. Manual/no-Herdr work has no pane proof, so the operator must explicitly request redelivery.
- Pending ownership records `pending_delivery: manual | interactive`. The prepared save writes this before crossing `runInteractivePrompt`. The Herdr adapter saves the acquired pane identity before starting the harness or sending the task prompt. Interruption and uncertain delivery preserve ownership for recovery. Interactive null-pane ownership still refuses redelivery as ambiguous. Version-1 ownership without this field migrates to interactive only when a pane id is already recorded; legacy null-pane ownership remains ambiguous and refuses.
- Before liveness checks or clear-before-dispatch, redelivery parses the pending artifact with the same acceptance rule as `workflow_wait`. `status: done` completes non-review artifacts; review artifacts also require `verdict: APPROVED | CHANGES_REQUIRED`, legal rework placement, schema-valid rework values, and a valid state transition. Accepted artifacts remain byte-identical and refuse with guidance to call `workflow_wait`. Malformed or incomplete artifacts continue to liveness validation.

A rejected code review can report `progress: advanced` or `progress: stalled`. Without that assessment, an unchanged rejected tree indicates a stall. Apnea sends a stalled phase back to the planner once. A second stall requires a human scope decision. Reaching the configured cap always requires a human reset. A reset preserves the prior rejection and the round number.

The CLI prints a runnable next command. JSON results expose one `legal_next` tool with `data.next` and any `data.next_args`. Pending work recommends wait. The plan’s `phase_count` selects the final `apnea commit --done` suggestion. A missing count prompts the operator to choose. A pending transaction always keeps its saved decision. A blocked review lists `data.human_next` instead of a model action.

## Resume

1. Re-resolve panes by role label (respawn if needed).
2. If expected artifact has valid front-matter → ingest and advance.
3. Else report state; **offer** explicit `redeliver=true` after liveness checks — never auto-dispatch.
4. If a worker exits, disappears or times out, inspect the worker and follow `data.human_next`. The error includes a local inspection command for an exited pane. Apnea leaves transcript access to the operator.
5. If a completed review cannot be checked within one wait call, retry once. Another exhausted call or an expired role deadline asks for a longer local wait. The review stays pending.
6. Skip clean-tree check on resume.

## Commit

- Orchestrator only.
- Plan review records the plan and its current phase count at dispatch. If a review input changes before acceptance, `wait` keeps the old response as evidence. Stop the prior reviewer and follow the `--redeliver` command in `data.human_next`. The new review uses its own path. Restoring the old bytes cannot revive a refused verdict.
- Code review records the candidate change, base and phase package. Approval also records the exact review artifact. Git uses the isolated index tree and full branch ref. Jujutsu uses the change ID, parent revisions and non-Apnea file changes.
- Apnea checks these inputs before verification and before it saves a commit transaction. A change invalidates approval and sends the phase back to code review. Use `apnea dispatch code_review` after restoring any missing files. Older approvals without recorded inputs also need a fresh review. A saved transaction still resumes directly.
- These checks detect drift in a trusted working copy. Workers can write repository files, including workflow state. The checks do not isolate workers.
- `workflow_commit_phase` runs phase package verify commands; non-zero → refuse.
- Commits are crash-recoverable transactions. After verification, the run
  prepares the commit and persists a durable `pending_commit` anchor in
  `state.json` (version 2) before completing it; every commit message body
  carries an `Apnea-Transaction: <uuid>` trailer line. A later
  `workflow_commit_phase` call that finds a pending transaction skips gates
  and verification, completes or recognizes the exact commit once (drift is
  refused), then advances. Cancellation after the anchor is saved does not
  undo the transaction.
- jj: `jj describe` + `jj new` after APPROVED; **bookmark `apnea/<slug>` at terminus**, not start.
- git: branch `apnea/<slug>` at start; one commit per phase.
- No push / remote PR in v1. Terminus artifact: `pr-description.md` (planner).

## Concurrency

One run per repo. Resume an existing run or use the human-facing abandon flow. A done run can instead be archived with `apnea finish` after worker termination is confirmed.

Jujutsu may have several revisions with one change ID. Apnea resolves the working copy and its single parent to full commit IDs. It checks the prepared parent, transaction marker and product diff before advancing. It checks the final commit again after moving workflow files out of the changeset. The bookmark and history use this final commit ID. Apnea refuses ambiguous ancestry and leaves divergent siblings alone.

Herdr 0.9.3 can acknowledge pane input without a response body. Apnea waits for the harness to report idle or done before sending its task pointer. After a silent acknowledgment, Apnea sends no duplicate input. If it cannot confirm acceptance, the artifact stays pending. Use `apnea wait` to check the result.
