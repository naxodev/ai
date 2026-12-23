import { nextAfter } from "../domain/state-machine.ts"
import type { RunState } from "../domain/types.ts"
import { ok } from "../result.ts"

/** Legacy pane fingerprints can contain the full command line. */
export function publicState(state: RunState) {
  return {
    ...state,
    role_panes: Object.fromEntries(
      Object.entries(state.role_panes).map(([role, { pane_id, label }]) => [
        role,
        { pane_id, label },
      ]),
    ),
  }
}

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
