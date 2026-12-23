import { nextAfter } from "../domain/state-machine.ts"
import type { RunState } from "../domain/types.ts"
import { ok } from "../result.ts"

export function guidedResult(
  state: RunState,
  message: string,
  data: Record<string, unknown>,
  cap?: number | null,
) {
  const guidance = nextAfter(state, cap)
  const actions = guidance.next ? [guidance.next] : []
  return ok(
    message,
    {
      ...data,
      ...guidance,
      legal_tools:
        state.step === "committing"
          ? ["workflow_commit_phase", "workflow_status"]
          : [...actions, "workflow_status"],
    },
    actions,
  )
}
