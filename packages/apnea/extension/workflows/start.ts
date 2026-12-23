import { randomUUID } from "node:crypto"
import { Effect, Result } from "effect"
import { packageRoot } from "../domain/paths.ts"
import { resetRecoveryLadder } from "../domain/recovery.ts"
import { apneaBranchPattern, slugify } from "../domain/slug.ts"
import { guidedResult, publicState } from "./next.ts"
import { GateRefused, NoRunState, VcsError, type AppError } from "../errors.ts"
import type { RunState } from "../domain/types.ts"
import type { ToolResult } from "../result.ts"
import { Config } from "../services/config.ts"
import { FileSystem } from "../services/file-system.ts"
import { RunStore } from "../services/run-store.ts"
import { Vcs } from "../services/vcs.ts"

export type StartParams = {
  goal: string
  slug?: string
  allow_dirty?: boolean
  action?: "start" | "resume" | "abandon"
}

/**
 * Start or resume an Apnea run. Legacy abandon calls refuse.
 * Refusals are tagged failures only — never ok:false ToolResults.
 */
export const startWorkflow = (
  params: StartParams,
  root: string,
): Effect.Effect<ToolResult, AppError, FileSystem | RunStore | Config | Vcs> =>
  Effect.gen(function* () {
    const store = yield* RunStore
    const fs = yield* FileSystem
    const config = yield* Config
    const vcsSvc = yield* Vcs
    const action = params.action ?? "start"

    if (action === "abandon") {
      return yield* new GateRefused({
        gate: "abandon",
        message:
          "Use the human-facing apnea abandon preview and confirmation flow.",
      })
    }

    const existing = yield* store.load(root)

    if (action === "resume") {
      if (!existing) return yield* new NoRunState({})
      // Never auto-dispatch; report reconcile info
      const pending = existing.pending_artifact
      let pendingStatus: string = "none"
      if (pending) {
        const absPath = pending.startsWith("/") ? pending : `${root}/${pending}`
        const present = yield* fs.projectPathExists(root, absPath)
        pendingStatus = present ? "artifact_exists" : "artifact_missing"
      }
      const cfg = yield* Effect.result(config.load(root))
      return guidedResult(
        existing,
        "resume: re-resolve panes by label; do not auto-dispatch",
        {
          state: publicState(existing),
          pending_status: pendingStatus,
          hint:
            existing.invalidated_review ||
            (existing.pending_recovery &&
              existing.pending_recovery !== "review_retry")
              ? "Worker recovery required. Follow human_next."
              : pendingStatus === "artifact_exists"
                ? "call workflow_wait to ingest pending artifact"
                : pendingStatus === "artifact_missing"
                  ? "offer same-round dispatch_role redeliver=true after proving the prior delivery is dead"
                  : "inspect workflow_status and continue legal next step",
        },
        Result.isSuccess(cfg) ? cfg.success.review_round_cap : null,
      )
    }

    // start
    if (existing) {
      return yield* new GateRefused({
        gate: "start",
        message:
          existing.step === "done"
            ? "The prior run is done. Use apnea finish to archive it before starting another run."
            : `state.json already exists (step=${existing.step}). Use action=resume or the human-facing apnea abandon flow.`,
        details: { step: existing.step, slug: existing.slug },
      })
    }

    const cfg = yield* config.load(root)

    const vcs = yield* vcsSvc.detect(root)
    if (!vcs) {
      return yield* new VcsError({
        message: "no .jj or .git — refuse auto-commit setup (init vcs first)",
      })
    }

    const allowDirty = params.allow_dirty === true
    if (!allowDirty && (yield* vcsSvc.isDirty(root, vcs))) {
      return yield* new GateRefused({
        gate: "clean_tree",
        message:
          "working tree is dirty (file content). Commit/clean first, or pass allow_dirty=true",
      })
    }

    const slug = params.slug?.trim() || slugify(params.goal)

    if (!apneaBranchPattern.test(`refs/heads/apnea/${slug}`)) {
      return yield* new GateRefused({
        gate: "slug",
        message:
          "Use a valid Git branch suffix such as feature/docs. Avoid spaces, empty components, leading dots and .lock suffixes.",
      })
    }

    if (vcs === "git") {
      yield* vcsSvc.ensureGitBranch(root, slug)
    }

    const state: RunState = {
      version: 2,
      verify_format: "section",
      run_id: randomUUID(),
      acquired_panes: [],
      slug,
      step: "planning",
      phase_index: 1,
      phase_count_hint: null,
      rounds: {},
      vcs,
      allow_dirty: allowDirty,
      goal: params.goal,
      last_error: null,
      pending_artifact: null,
      pending_role: null,
      pending_delivery: null,
      pending_pane_id: null,
      pending_pane_label: null,
      pending_started_at: null,
      pending_deadline_ms: null,
      pending_nudged_at: null,
      pending_final_grace: false,
      pending_extended: false,
      role_panes: {},
      package_root: packageRoot(),
      reviewer_tree_fingerprint: null,
      current_phase_package: null,
      current_code_review: null,
      required_rework: null,
      pending_commit: null,
    }
    // The literal above assigns the ladder's fields; this re-asserts them
    // through the shared helper so a rung added there cannot be missed here.
    // The type checker only catches a missing REQUIRED field — a flag added
    // with a schema default would leave a fresh run carrying a stale rung.
    resetRecoveryLadder(state)
    if (
      yield* fs.projectPathExists(root, `${root}/.apnea/runs/${state.run_id}`)
    )
      return yield* new GateRefused({
        gate: "start",
        message:
          "Run namespace already exists. Retry start to allocate a fresh identity.",
      })
    yield* store.save(state, root)

    return guidedResult(
      state,
      `started run slug=${slug} vcs=${vcs} step=planning. NEXT: dispatch_role kind=plan, then workflow_wait.`,
      {
        state,
        profiles: Object.keys(cfg.profiles),
        roles: cfg.roles,
        note: "start only writes state — it does not launch roles. Orchestrator must dispatch plan immediately.",
      },
      cfg.review_round_cap,
    )
  })
