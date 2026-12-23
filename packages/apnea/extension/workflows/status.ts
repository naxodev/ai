import { Effect, Result } from "effect"
import { guidedResult, publicState } from "./next.ts"
import type { AppError } from "../errors.ts"
import { ok, type ToolResult } from "../result.ts"
import { Config } from "../services/config.ts"
import { RunStore } from "../services/run-store.ts"
import { Vcs } from "../services/vcs.ts"

/**
 * Read-only snapshot. Missing state is a success (`has_state: false`),
 * not NoRunState. Corrupt state may fail as StateCorrupt.
 */
export const statusWorkflow = (
  root: string,
): Effect.Effect<ToolResult, AppError, RunStore | Config | Vcs> =>
  Effect.gen(function* () {
    const store = yield* RunStore
    const config = yield* Config
    const vcsSvc = yield* Vcs
    const state = yield* store.load(root)
    if (!state) {
      return ok("no active run", { has_state: false }, ["workflow_start"])
    }

    // Config summary never fails the tool
    const cfgR = yield* Effect.result(config.load(root))
    const cfgSummary: Record<string, unknown> = Result.isSuccess(cfgR)
      ? {
          roles: cfgR.success.roles,
          review_round_cap: cfgR.success.review_round_cap,
        }
      : { config_error: cfgR.failure.message }

    const vcs = yield* vcsSvc.detect(root)
    return guidedResult(
      state,
      `step=${state.step} phase=${state.phase_index}`,
      {
        state: publicState(state),
        config: cfgSummary,
        dirty: vcs ? yield* vcsSvc.isDirty(root, vcs) : null,
      },
      Result.isSuccess(cfgR) ? cfgR.success.review_round_cap : null,
    )
  })
