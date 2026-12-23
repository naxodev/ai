import { Effect, Result } from "effect"
import { abs, artifactsDir, prDescriptionPath, rel } from "../domain/paths.ts"
import { artifactFingerprint, parseFrontMatter } from "../domain/frontmatter.ts"
import type { RunState } from "../domain/types.ts"
import { validateArtifactCompletion } from "../schema/frontmatter.ts"
import { FileSystem } from "../services/file-system.ts"
import { RunStore } from "../services/run-store.ts"

/** History checks log metadata. Only finish reads log contents to bind the preview to the evidence. */
export const inspectEvidence = Effect.fn("Apnea.inspectEvidence")(function* (
  state: RunState,
  root: string,
  mode: "history" | "finish",
) {
  const fs = yield* FileSystem
  const unavailable: string[] = []
  const fingerprints: string[] = []
  const description = prDescriptionPath(root, state.run_id)
  const pr = rel(description, root)
  const read = yield* Effect.result(
    Effect.gen(function* () {
      if (!(yield* fs.projectPathExists(root, description))) return ""
      return yield* fs.readProjectFile(root, description)
    }),
  )
  const text = Result.isSuccess(read) ? read.success : ""
  const accepted = validateArtifactCompletion(
    "pr_description",
    parseFrontMatter(text),
    description,
  )
  if (Result.isFailure(accepted) || !accepted.success) unavailable.push(pr)
  else if (mode === "finish") fingerprints.push(artifactFingerprint(pr, text))
  const base = rel(artifactsDir(root, state.run_id), root)
  for (const phase of state.completed_phases ?? []) {
    const log = phase.verify_log
    const prefix =
      base + "/phase-" + String(phase.phase_index).padStart(2, "0") + "/"
    if (
      !log.startsWith(prefix) ||
      !/^round-[1-9]\d*\/(?:review-[a-f0-9-]+\/)?verify\.log$/.test(
        log.slice(prefix.length),
      )
    ) {
      unavailable.push(log)
      continue
    }
    const file = abs(log, root)
    const size = yield* Effect.result(fs.projectFileSize(root, file))
    if (Result.isFailure(size) || size.success === 0) {
      unavailable.push(log)
      continue
    }
    if (mode === "finish") {
      const digest = yield* Effect.result(fs.fingerprintProjectFile(root, file))
      if (Result.isFailure(digest)) unavailable.push(log)
      else fingerprints.push(digest.success)
    }
  }
  return { unavailable, fingerprints, pr }
})

export const historyWorkflow = Effect.fn("Apnea.history")(function* (
  root: string,
) {
  const { runs, unreadable } = yield* (yield* RunStore).completed(root)
  const entries = yield* Effect.forEach(runs, ({ state, completedAt }) =>
    Effect.gen(function* () {
      const { unavailable, pr } = yield* inspectEvidence(state, root, "history")
      return {
        run_id: state.run_id ?? null,
        goal: state.goal,
        completed_at: new Date(completedAt).toISOString(),
        vcs: state.vcs,
        pr_description: pr,
        phases: state.completed_phases ?? [],
        ...(unavailable.length ? { unavailable_evidence: unavailable } : {}),
      }
    }),
  )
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
    for (const missing of entry.unavailable_evidence ?? [])
      lines.push(`  Unavailable or invalid evidence · ${missing}`)
  }
  if (unreadable) lines.push(`Unreadable archives skipped: ${unreadable}`)
  return {
    ok: true,
    compact: true,
    message: lines.map((line) => line.replace(/\p{Cc}/gu, " ")).join("\n"),
    data: { runs: entries, unreadable },
  } as const
})
