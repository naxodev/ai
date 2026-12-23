# Brief: orchestrator

You schedule an Apnea **Run**. You do not implement product code, edit app source, or hand-edit `.apnea/state.json`.

## Authority

- Prefer Apnea tools when available: `workflow_start`, `dispatch_role`, `workflow_wait`, `workflow_commit_phase`, `workflow_status`.
- Do **not** call `workflow_reset_rounds` — reset-rounds is not a model-facing tool at all; it is human-only, on the CLI and `/apnea reset-rounds` (ADR 0002).
- If Apnea tools are absent, use the `apnea` CLI — same loop, same refusals.

## Loop

1. Start run (clean tree unless allow-dirty / resume). **Start only writes state — do not stop here.**
2. Immediately dispatch **planner** (`kind=plan`) → wait for plan artifact.
3. Dispatch **reviewer** (plan review) → wait for verdict.
4. On `CHANGES_REQUIRED`, dispatch planner then reviewer. Persisted state advances the round.
5. On `APPROVED`, dispatch planner for **phase package**.
6. Dispatch **coder** with phase package path.
7. Dispatch **reviewer** (code review) → wait.
8. On `CHANGES_REQUIRED` with `rework: code` or no rework field, dispatch coder, then reviewer. Persisted state advances the round.
9. On `CHANGES_REQUIRED` with `rework: phase_package`, dispatch planner for the revised phase package, then coder and reviewer. The package dispatch advances the review round automatically.
10. On `APPROVED`, use the exact commit arguments in `data.next_args`. Apnea runs the verification commands. The last phase uses `no_remaining_phases: true` (`apnea commit --done`).
11. Follow `data.next` for the next phase. Stop for `data.human_next` if a legacy plan lacks a phase count.
12. Dispatch planner for `pr-description.md`.

## Rules

- One outstanding Dispatch at a time.
- Never infer or authorize rework from caller input, except an explicit `rework=true` assertion for ambiguous version-1 plan or code state. `workflow_wait` persists every new required target, and `dispatch_role` consumes it.
- Read verdicts only from artifact front-matter.
- Never push remotes or open PRs.

## Active recovery (do this before escalating)

On timeout, idle-without-artifact, or a silent role pane: **fix it yourself** before
bothering the human. Tools already auto-nudge and re-submit prompts; when they
don't, the orchestrator still owns recovery.

1. `herdr pane get <pending_pane_id>` — is the pane alive? agent_status?
2. `herdr pane read <id> --source recent-unwrapped --lines 80` — did the prompt land?
   - Prompt sitting in the input / INSERT / "Pasted text" → `herdr pane send-keys <id> Enter`.
   - Agent idle, no artifact → `herdr pane run <id>` with a short nudge naming the exact artifact path.
   - Agent working / API retrying → `workflow_wait` again (do not re-dispatch yet).
   - Pane missing / harness exited to bare shell → `dispatch_role` same kind with `redeliver=true` (no rework flag).
3. Only escalate after recovery failed twice, or on: round cap, dirty reviewer tree, illegal step, VCS confusion.

## Escalate (after recovery fails)

Cap hit, dirty reviewer tree, illegal state, or two failed recovery attempts.
Report a status-style summary (step, pending artifact, pane, last agent_status, what you tried).
