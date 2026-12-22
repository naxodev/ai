import { Effect } from "effect"
import { prDescriptionPath, rel } from "../domain/paths.ts"
import { RunStore } from "../services/run-store.ts"

export const historyWorkflow = Effect.fn("Apnea.history")(function* (
  root: string,
) {
  const { runs, unreadable } = yield* (yield* RunStore).completed(root)
  const entries = runs.map(({ state, completedAt }) => ({
    run_id: state.run_id ?? null,
    goal: state.goal,
    completed_at: new Date(completedAt).toISOString(),
    vcs: state.vcs,
    pr_description: rel(prDescriptionPath(root, state.run_id), root),
    phases: state.completed_phases ?? [],
  }))
  const lines = [
    entries.length ? "Completed runs, newest first" : "No completed runs",
  ]
  for (const entry of entries) {
    const goal = entry.goal.replace(/\s+/gu, " ").slice(0, 120)
    lines.push(`${entry.completed_at} · ${goal}`, `  ${entry.pr_description}`)
    for (const phase of entry.phases)
      lines.push(
        `  Phase ${phase.phase_index} · ${entry.vcs} ${phase.commit_id} · ${phase.verify_log}`,
      )
  }
  if (unreadable) lines.push(`Unreadable archives skipped: ${unreadable}`)
  return {
    ok: true,
    compact: true,
    message: lines.map((line) => line.replace(/\p{Cc}/gu, " ")).join("\n"),
    data: { runs: entries, unreadable },
  } as const
})
