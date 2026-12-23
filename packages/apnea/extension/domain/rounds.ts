import type { RunState, ReworkTarget } from "./types.ts"

export function roundKey(phaseIndex: number, gate: string): string {
  if (gate === "plan_review") return "plan_review"
  if (gate === "finishing") return "finishing"
  const n = String(phaseIndex).padStart(2, "0")
  return `phase-${n}/${gate}`
}

export function getRound(state: Pick<RunState, "rounds">, key: string): number {
  return state.rounds[key] ?? 1
}

export function setRound(state: RunState, key: string, n: number): void {
  state.rounds[key] = n
}

export function exceedsRoundCap(
  state: Pick<RunState, "rounds" | "review_resets">,
  key: string,
  cap: number,
  round = getRound(state, key),
): boolean {
  return round - (state.review_resets?.[key] ?? 0) > cap
}

export function reviewDecision(
  state: Pick<RunState, "phase_index" | "phase_review_progress">,
) {
  const reason = state.phase_review_progress?.decision
  if (!reason) return
  const problem =
    reason === "stalled_after_replan"
      ? "Review stalled after revising the package."
      : "Review reached the round limit."
  return (
    problem +
    " Choose a new scope or strategy before running apnea reset-rounds " +
    roundKey(state.phase_index, "code_review")
  )
}

/** A planner can revise a stalled package once within the current review allowance. */
export function rejectedReviewTarget(
  state: RunState,
  cap: number,
  requested: ReworkTarget,
  assessment?: "advanced" | "stalled",
): ReworkTarget {
  const key = roundKey(state.phase_index, "code_review")
  const round = getRound(state, key)
  const progress = (state.phase_review_progress ??= {
    rejected_tree: null,
    recovery_round: null,
    decision: null,
  })
  const tree = state.reviewer_tree_fingerprint
  const stalled =
    assessment === "stalled" ||
    (assessment !== "advanced" &&
      tree !== null &&
      tree === progress.rejected_tree)
  progress.rejected_tree = tree
  const capped = exceedsRoundCap(state, key, cap, round + 1)
  if (progress.recovery_round !== null) {
    if (stalled) progress.decision = "stalled_after_replan"
    else if (capped) progress.decision = "round_limit"
  } else if (stalled || capped) {
    progress.recovery_round = round
    return "phase_package"
  }
  return requested
}
