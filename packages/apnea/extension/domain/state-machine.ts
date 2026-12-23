import { Result } from "effect"
import { inferKind } from "./artifact-kind.ts"
import { IllegalTool } from "../errors.ts"
import {
  exceedsRoundCap,
  getRound,
  roundKey,
  reviewDecision,
} from "./rounds.ts"
import type { ReworkTarget, Role, Step, RunState } from "./types.ts"

/** Legal next steps after a successful transition from `step`. */
export const LEGAL_TOOLS: Record<
  Step,
  Array<
    | "workflow_start"
    | "dispatch_role"
    | "workflow_wait"
    | "workflow_commit_phase"
    | "workflow_status"
  >
> = {
  planning: ["dispatch_role", "workflow_wait", "workflow_status"],
  plan_review: ["dispatch_role", "workflow_wait", "workflow_status"],
  phase_packaging: ["dispatch_role", "workflow_wait", "workflow_status"],
  coding: ["dispatch_role", "workflow_wait", "workflow_status"],
  code_review: ["dispatch_role", "workflow_wait", "workflow_status"],
  committing: ["workflow_commit_phase", "workflow_status"],
  finishing: ["dispatch_role", "workflow_wait", "workflow_status"],
  done: ["workflow_status"],
}

export type ToolName = (typeof LEGAL_TOOLS)[Step][number]

type Delivery = Pick<RunState, "pending_delivery" | "pending_pane_id">
const unclearOwnership = (state: Delivery) =>
  state.pending_delivery === null ||
  (state.pending_delivery === "interactive") !==
    (state.pending_pane_id !== null)
const unclearOwnershipHint =
  "The previous worker cannot be identified safely. Inspect and stop all work. Use apnea abandon to preview recovery before starting a fresh run."
export const invalidReviewHint = (
  kind: "plan_review" | "code_review",
  state: Delivery,
) =>
  unclearOwnership(state)
    ? unclearOwnershipHint
    : `Check the changes and stop the previous reviewer. Then run apnea dispatch ${kind} --redeliver for a fresh review.`

export const reviewTimeoutHint =
  "The review checks ran out of time. Inspect the repository, then run apnea wait --budget=240000 in a local terminal with a longer timeout."

type NextAction = {
  next?: "dispatch_role" | "workflow_wait" | "workflow_commit_phase"
  next_args?: { kind: DispatchKind } | { no_remaining_phases: boolean }
  human_next?: string
}

/** LEGAL_TOOLS describes each step. Only the current owner can advance it. */
export function nextAfter(
  state: Pick<
    RunState,
    | "step"
    | "pending_commit"
    | "pending_artifact"
    | "pending_delivery"
    | "pending_pane_id"
    | "phase_index"
    | "phase_count_hint"
    | "rounds"
    | "required_rework"
    | "review_resets"
    | "phase_review_progress"
    | "invalidated_review"
    | "pending_recovery"
  >,
  cap?: number | null,
): NextAction {
  if (state.pending_commit)
    return {
      next: "workflow_commit_phase",
      next_args: {
        no_remaining_phases: state.pending_commit.no_remaining_phases,
      },
    }
  if (state.step === "done") return { human_next: "apnea finish" }
  if (cap === null)
    return { human_next: "Repair the Apnea configuration, then resume." }
  if (state.invalidated_review)
    return { human_next: invalidReviewHint(state.invalidated_review, state) }
  if (state.pending_artifact && state.pending_recovery === "review_timeout")
    return { human_next: reviewTimeoutHint }
  if (
    state.pending_artifact &&
    state.pending_recovery &&
    state.pending_recovery !== "review_retry"
  ) {
    if (unclearOwnership(state)) return { human_next: unclearOwnershipHint }
    const pending = inferKind(state.pending_artifact)
    const retry = Result.isSuccess(pending)
      ? `apnea dispatch ${pending.success} --redeliver`
      : "the same dispatch with --redeliver"
    return {
      human_next: `Inspect the worker and artifact. Run apnea wait if the artifact is complete. Only after confirming the worker stopped, use ${retry}.`,
    }
  }
  if (state.pending_artifact) return { next: "workflow_wait" }
  if (state.step === "committing") {
    const count = state.phase_count_hint
    if (count === null || count < state.phase_index)
      return {
        human_next:
          "Check the approved plan. Run apnea commit --done for the last phase or apnea commit if more remain.",
      }
    return {
      next: "workflow_commit_phase",
      next_args: { no_remaining_phases: count === state.phase_index },
    }
  }
  const decision = reviewDecision(state)
  if (decision) return { human_next: decision }
  const kind = state.required_rework ?? allowedKinds(state.step)[0]
  if (!kind) return {}
  if (kind !== "pr_description" && cap !== undefined) {
    const key = roundKey(
      state.phase_index,
      kind === "plan" || kind === "plan_review" ? "plan_review" : "code_review",
    )
    const round = getRound(state, key) + (state.required_rework ? 1 : 0)
    if (exceedsRoundCap(state, key, cap, round))
      return { human_next: `apnea reset-rounds ${key}` }
  }
  return { next: "dispatch_role", next_args: { kind } }
}

/**
 * Single source of truth for dispatch kinds — the Pi tool param schema
 * (`extension/index.ts`), the `state.json` codec (`schema/state.ts`) and the
 * `/apnea dispatch` completion list all derive from this tuple.
 */
export const DISPATCH_KINDS = [
  "plan",
  "plan_review",
  "phase_package",
  "code",
  "code_review",
  "pr_description",
] as const

export type DispatchKind = (typeof DISPATCH_KINDS)[number]

export function expectedRole(kind: DispatchKind): Role {
  switch (kind) {
    case "plan":
    case "phase_package":
    case "pr_description":
      return "planner"
    case "plan_review":
    case "code_review":
      return "reviewer"
    case "code":
      return "coder"
  }
}

export function allowedKinds(step: Step): DispatchKind[] {
  switch (step) {
    case "planning":
      return ["plan"]
    case "plan_review":
      return ["plan_review", "plan"] // plan = rework after CHANGES_REQUIRED
    case "phase_packaging":
      return ["phase_package"]
    case "coding":
      return ["code"]
    case "code_review":
      return ["code_review", "code"]
    case "finishing":
      return ["pr_description"]
    default:
      return []
  }
}

export function stepAfterArtifact(
  kind: DispatchKind,
  verdict: string | undefined,
  rework?: ReworkTarget,
): Step | { error: string } {
  switch (kind) {
    case "plan":
      return "plan_review"
    case "plan_review":
      if (verdict === "APPROVED") return "phase_packaging"
      if (verdict === "CHANGES_REQUIRED") return "planning"
      return { error: "plan_review artifact missing verdict" }
    case "phase_package":
      return "coding"
    case "code":
      return "code_review"
    case "code_review":
      if (verdict === "APPROVED") return "committing"
      if (verdict === "CHANGES_REQUIRED")
        return rework === "phase_package" ? "phase_packaging" : "coding"
      return { error: "code_review artifact missing verdict" }
    case "pr_description":
      return "done"
  }
}

/**
 * Policy check: is `tool` legal at `step`?
 * Returns Result.fail(IllegalTool) instead of throwing (no Object.assign cast).
 */
export function toolAllowed(
  step: Step,
  tool: ToolName,
): Result.Result<void, IllegalTool> {
  const legal = LEGAL_TOOLS[step]
  if (!legal.includes(tool as (typeof legal)[number])) {
    return Result.fail(
      new IllegalTool({
        step,
        tool,
        legal: [...legal],
      }),
    )
  }
  return Result.succeed(undefined)
}
