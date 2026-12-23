import { Effect } from "effect"
import { getRound, roundKey } from "../domain/rounds.ts"
import { GateRefused, type AppError } from "../errors.ts"
import { ok, type ToolResult } from "../result.ts"
import { RunStore } from "../services/run-store.ts"

/**
 * Human-only: reset rework counter for a gate key.
 * Missing/corrupt state → NoRunState / StateCorrupt.
 */
export const resetRoundsWorkflow = (
  params: { gate: string },
  root: string,
): Effect.Effect<ToolResult, AppError, RunStore> =>
  Effect.gen(function* () {
    const store = yield* RunStore
    const state = yield* store.require(root)
    const key = params.gate
    const prev = getRound(state, key)
    if (
      !Object.hasOwn(state.rounds, key) ||
      !/^(plan_review|phase-\d+\/code_review)$/.test(key)
    )
      return yield* new GateRefused({
        gate: "reset",
        message: "Use the existing review gate key from the round cap refusal.",
      })
    state.review_resets = { ...state.review_resets, [key]: prev }
    if (key === roundKey(state.phase_index, "code_review"))
      delete state.phase_review_progress
    state.last_error = null
    yield* store.save(state, root)
    return ok(`renewed review allowance for ${key} after round ${prev}`, {
      note: "human-only tool; orchestrator must not call this",
    })
  })
