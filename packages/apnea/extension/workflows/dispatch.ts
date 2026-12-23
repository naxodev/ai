import {
  extractVerifyBlocks,
  formatVerifyBlock,
  verifySectionHelp,
} from "../domain/verify-commands.ts"
import { createHash, randomUUID } from "node:crypto"
import * as path from "node:path"
import { Cause, Clock, Effect, Exit, Result } from "effect"
import { inferKind } from "../domain/artifact-kind.ts"
import { artifactFingerprint, parseFrontMatter } from "../domain/frontmatter.ts"
import { looksLikeShellOnly } from "../domain/herdr.ts"
import {
  abs,
  approvedPlanPath,
  packageRoot,
  phaseDir,
  planPath,
  planReviewPath,
  prDescriptionPath,
  rel,
  tasksDir,
} from "../domain/paths.ts"
import { resetRecoveryLadder } from "../domain/recovery.ts"
import {
  exceedsRoundCap,
  reviewDecision,
  getRound,
  roundKey,
  setRound,
} from "../domain/rounds.ts"
import {
  allowedKinds,
  expectedRole,
  toolAllowed,
  type DispatchKind,
} from "../domain/state-machine.ts"
import { deadlineAfter, timeoutMsForKind } from "../domain/timeouts.ts"
import {
  ArtifactInvalid,
  GateRefused,
  HerdrError,
  IllegalKind,
  type AppError,
} from "../errors.ts"
import type { Role } from "../domain/types.ts"
import {
  LEGACY_CODE_REWORK,
  LEGACY_PLAN_REWORK,
  ROLE_MODE,
} from "../domain/types.ts"
import { ok, type ToolResult } from "../result.ts"
import { validateArtifactCompletion } from "../schema/frontmatter.ts"
import { Config } from "../services/config.ts"
import { FileSystem } from "../services/file-system.ts"
import { Herdr, type RolePaneRef } from "../services/herdr.ts"
import { RunStore } from "../services/run-store.ts"
import { Vcs } from "../services/vcs.ts"

export type DispatchParams = {
  kind: DispatchKind
  task_markdown?: string
  /** @deprecated Assertion only. Persisted state owns rework through 0.2.x. */
  rework?: boolean
  /** Reuse persisted pending ownership after a demonstrably dead delivery. */
  redeliver?: boolean
}

function taskBody(opts: {
  kind: DispatchKind
  role: Role
  goal: string
  artifactRel: string
  briefAbs: string
  extra: string
}): string {
  return `# Dispatch: ${opts.role} (${opts.kind})

## Role

${opts.role}

## Brief

Read and follow:

\`${opts.briefAbs}\`

## Goal

${opts.goal}

## Artifact

Write **exactly**:

\`${opts.artifactRel}\`

Front-matter must include \`status: done\`. Review artifacts also need \`verdict: APPROVED | CHANGES_REQUIRED\` and optional \`nits\`. A code-review \`CHANGES_REQUIRED\` may use \`rework: code | phase_package\`; absent means code.

Write a nonempty body. Write the complete artifact to a temporary file in the same directory, then rename it to the required path. Do not add comments to field values.

## Details

${opts.extra}

## Rules

- Do not invent artifact paths.
- Do not edit \`.apnea/state.json\`.
- Do not commit / push.
`
}

function freshReviewPath(roundDir: string) {
  return path.join(roundDir, "review-" + randomUUID(), "code-review.md")
}

function codeReviewRoundKey(phaseIndex: number): string {
  return roundKey(phaseIndex, "code_review")
}

function herdrAfterRollback(
  e: HerdrError,
  context: { readonly task_attempted: string; readonly artifact: string },
  rollbackErrors: readonly string[],
): HerdrError {
  return new HerdrError({
    message: e.message,
    ...(e.command !== undefined ? { command: e.command } : {}),
    details: {
      ...(e.details ?? {}),
      ...context,
      rolled_back: rollbackErrors.length === 0,
      ...(rollbackErrors.length > 0
        ? { rollback_errors: [...rollbackErrors] }
        : {}),
    },
  })
}

/**
 * Write task file, open an interactive harness TUI in a reusable Herdr pane,
 * wait until idle, then submit a short pointer prompt.
 * Refusals are tagged failures only — never ok:false ToolResults.
 */
export const dispatchWorkflow = (
  params: DispatchParams,
  root: string,
  // `packageRoot` override for tests. The real resolver reads the actual
  // filesystem with node:fs — below the FileSystem service every other file
  // access here goes through — so without this seam the stale-root tests had
  // to seed the fake filesystem at a path derived from wherever the suite
  // happened to run.
  opts: { packageRoot?: () => string } = {},
): Effect.Effect<
  ToolResult,
  AppError,
  FileSystem | RunStore | Config | Vcs | Herdr
> =>
  Effect.gen(function* () {
    const store = yield* RunStore
    const fs = yield* FileSystem
    const config = yield* Config
    const vcsSvc = yield* Vcs
    const herdr = yield* Herdr

    const state = yield* store.require(root)
    const redeliver = params.redeliver === true

    const allowed = toolAllowed(state.step, "dispatch_role")
    if (Result.isFailure(allowed)) {
      return yield* allowed.failure
    }

    const decision = reviewDecision(state)
    if (decision)
      return yield* new GateRefused({
        gate: "scope_decision",
        message: decision,
        details: { review: state.current_code_review },
      })
    if (state.pending_artifact != null && !redeliver) {
      return yield* new GateRefused({
        gate: "dispatch_pending",
        message:
          "a role dispatch is already pending; call workflow_wait before dispatching again",
        details: {
          pending_artifact: state.pending_artifact,
          pending_role: state.pending_role,
          pending_pane_id: state.pending_pane_id,
        },
      })
    }
    if (state.pending_artifact == null && redeliver) {
      return yield* new GateRefused({
        gate: "redelivery",
        message: "redeliver=true requires an existing pending dispatch",
      })
    }

    const role = expectedRole(params.kind)
    const pendingArtifact = state.pending_artifact
    if (redeliver && pendingArtifact != null) {
      const inferred = inferKind(pendingArtifact)
      if (Result.isFailure(inferred) || inferred.success !== params.kind) {
        return yield* new GateRefused({
          gate: "redelivery",
          message: `pending artifact does not belong to ${params.kind}`,
          details: {
            pending_artifact: pendingArtifact,
            inferred_kind: Result.isSuccess(inferred)
              ? inferred.success
              : "unknown",
          },
        })
      }
      if (state.pending_role !== role) {
        return yield* new GateRefused({
          gate: "redelivery",
          message: `pending role does not match ${params.kind}`,
          details: { pending_role: state.pending_role, expected_role: role },
        })
      }
      const pendingAbs = abs(pendingArtifact, root)
      if (yield* fs.projectPathExists(root, pendingAbs)) {
        const pendingText = yield* fs.readProjectFile(root, pendingAbs).pipe(
          Effect.mapError(
            (error) =>
              new ArtifactInvalid({
                artifact: pendingArtifact,
                message: error.message,
              }),
          ),
        )
        const frontmatter = parseFrontMatter(pendingText)
        const completion = validateArtifactCompletion(
          inferred.success,
          frontmatter,
          pendingArtifact,
          state.verify_format,
        )
        if (
          state.invalidated_review !== params.kind &&
          Result.isSuccess(completion) &&
          completion.success !== null
        ) {
          return yield* new GateRefused({
            gate: "redelivery",
            message:
              "pending artifact is already complete; call workflow_wait instead of redelivering",
            details: {
              artifact: pendingArtifact,
              kind: inferred.success,
              verdict: completion.success.frontmatter.verdict ?? null,
              next: "workflow_wait",
              guidance: "call workflow_wait to ingest the completed artifact",
            },
          })
        }
      }
      if (state.pending_delivery === null) {
        return yield* new GateRefused({
          gate: "redelivery",
          message:
            "pending delivery mode is unknown; null-pane legacy ownership is ambiguous",
          details: { pending_delivery: null, liveness: "ambiguous" },
        })
      }
      if (
        state.pending_delivery === "interactive" &&
        state.pending_pane_id === null
      ) {
        return yield* new GateRefused({
          gate: "redelivery",
          message:
            "interactive delivery has no persisted pane id; prior acceptance is ambiguous",
          details: { pending_delivery: "interactive", liveness: "ambiguous" },
        })
      }
      if (
        state.pending_delivery === "manual" &&
        state.pending_pane_id !== null
      ) {
        return yield* new GateRefused({
          gate: "redelivery",
          message: "manual delivery cannot own an interactive pane",
          details: {
            pending_delivery: "manual",
            pane_id: state.pending_pane_id,
            liveness: "ambiguous",
          },
        })
      }
      if (state.required_rework !== null || params.rework === true) {
        return yield* new GateRefused({
          gate: "redelivery",
          message:
            "redelivery reuses consumed ownership and cannot start or assert rework",
          details: { required_rework: state.required_rework },
        })
      }
    }

    const kinds = allowedKinds(state.step)
    if (!kinds.includes(params.kind)) {
      return yield* new IllegalKind({
        step: state.step,
        kind: params.kind,
        allowed: kinds,
      })
    }

    const legacyPlanAssertion =
      state[LEGACY_PLAN_REWORK] === true &&
      state.step === "planning" &&
      params.kind === "plan" &&
      params.rework === true
    const legacyCodeAssertion =
      state[LEGACY_CODE_REWORK] === true &&
      state.step === "coding" &&
      params.kind === "code" &&
      params.rework === true
    if (legacyPlanAssertion) state.required_rework = "plan"
    if (legacyCodeAssertion) state.required_rework = "code"

    const requiredRework = state.required_rework
    if (params.rework === true && requiredRework === null) {
      return yield* new GateRefused({
        gate: "rework",
        message:
          "rework=true is only a deprecated assertion; state has no required rework",
      })
    }
    if (requiredRework !== null && params.kind !== requiredRework) {
      return yield* new GateRefused({
        gate: "rework",
        message: `state requires ${requiredRework} rework before dispatching ${params.kind}`,
        details: { required_rework: requiredRework },
      })
    }
    const isRework = !redeliver && requiredRework === params.kind
    const stateBeforeDispatch = structuredClone(state)

    const cfg = yield* config.load(root)
    const roleTimeoutMs = timeoutMsForKind(params.kind, cfg.timeouts_ms)
    // Validate the orchestrator's current pane before creating task artifacts.
    // A stale inherited environment is equivalent to running outside Herdr;
    // other CLI failures remain typed errors and stop dispatch.
    const availability = yield* Effect.result(herdr.availability)
    if (Result.isFailure(availability)) {
      if (redeliver && state.pending_pane_id != null) {
        return yield* new GateRefused({
          gate: "redelivery",
          message: "cannot verify whether the prior pane is still live",
          details: { pane_id: state.pending_pane_id, liveness: "ambiguous" },
        })
      }
      return yield* availability.failure
    }
    const herdrAvailability = availability.success

    if (redeliver && state.pending_pane_id != null) {
      if (herdrAvailability !== "available") {
        return yield* new GateRefused({
          gate: "redelivery",
          message:
            "cannot prove the prior pane is dead while Herdr is unavailable",
          details: { pane_id: state.pending_pane_id, liveness: "ambiguous" },
        })
      }
      const pane = yield* Effect.exit(herdr.paneGet(state.pending_pane_id))
      if (Exit.isFailure(pane)) {
        return yield* new GateRefused({
          gate: "redelivery",
          message: "cannot verify whether the prior pane is still live",
          details: { pane_id: state.pending_pane_id, liveness: "ambiguous" },
        })
      }
      if (!pane.value.ok && pane.value.missing !== true) {
        return yield* new GateRefused({
          gate: "redelivery",
          message: "prior pane lookup failed without proof that it is missing",
          details: { pane_id: state.pending_pane_id, liveness: "ambiguous" },
        })
      }
      if (pane.value.ok && pane.value.agent_status !== "done") {
        const foreground = yield* Effect.exit(
          herdr.paneForegroundNames(state.pending_pane_id),
        )
        const shellOnly =
          Exit.isSuccess(foreground) && looksLikeShellOnly(foreground.value)
        if (!shellOnly) {
          const status = pane.value.agent_status ?? "unknown"
          return yield* new GateRefused({
            gate: "redelivery",
            message: `prior pane is ${status}; refusing duplicate delivery`,
            details: {
              pane_id: state.pending_pane_id,
              liveness:
                status === "working" ||
                status === "blocked" ||
                status === "idle"
                  ? "live"
                  : "ambiguous",
            },
          })
        }
      }
    }

    // --- Round numbers (increment ONLY on rework after CHANGES_REQUIRED) ---
    let round = 1
    if (params.kind === "plan" || params.kind === "plan_review") {
      const key = roundKey(0, "plan_review")
      if (isRework && params.kind === "plan") {
        // starting a new plan revision after CHANGES_REQUIRED → next review round
        setRound(state, key, getRound(state, key) + 1)
      } else if (!state.rounds[key]) {
        setRound(state, key, 1)
      }
      round = getRound(state, key)
    } else if (
      params.kind === "code" ||
      params.kind === "code_review" ||
      params.kind === "phase_package"
    ) {
      const key = codeReviewRoundKey(state.phase_index)
      if (isRework && params.kind === "code") {
        setRound(state, key, getRound(state, key) + 1)
      } else if (isRework && params.kind === "phase_package") {
        setRound(state, key, getRound(state, key) + 1)
      } else if (!state.rounds[key]) {
        setRound(state, key, 1)
      }
      round = getRound(state, key)
    }

    // Cap: number of review rounds (rework count)
    const capKey =
      params.kind === "plan" || params.kind === "plan_review"
        ? roundKey(0, "plan_review")
        : codeReviewRoundKey(state.phase_index)
    if (
      !redeliver &&
      (params.kind === "plan" ||
        params.kind === "code" ||
        params.kind === "phase_package" ||
        params.kind === "plan_review" ||
        params.kind === "code_review") &&
      exceedsRoundCap(state, capKey, cfg.review_round_cap)
    ) {
      return yield* new GateRefused({
        gate: "round_cap",
        message: `review round cap ${cfg.review_round_cap} exceeded for ${capKey}. Human: apnea reset-rounds ${capKey} (or /apnea reset-rounds ${capKey}).`,
        details: { gate_key: capKey, cap: cfg.review_round_cap },
      })
    }

    const roundDir = phaseDir(state.phase_index, round, root, state.run_id)
    const draftPlan = rel(planPath(root, state.run_id), root)
    let plan = draftPlan
    if (
      params.kind !== "plan" &&
      params.kind !== "plan_review" &&
      state.plan_review_input
    ) {
      const approved = approvedPlanPath(root, state.run_id)
      if (
        !(yield* fs.projectPathExists(root, approved)) ||
        artifactFingerprint(
          draftPlan,
          yield* fs.readProjectFile(root, approved),
        ) !== state.plan_review_input.digest
      )
        return yield* new GateRefused({
          gate: "approved_plan",
          message:
            "Restore the approved plan snapshot before dispatching. Start a new run to change scope.",
          details: { artifact: rel(approved, root) },
        })
      plan = rel(approved, root)
    }
    const pkg =
      state.current_phase_package ??
      rel(
        path.join(
          phaseDir(state.phase_index, 1, root, state.run_id),
          "phase-package.md",
        ),
        root,
      )
    const rejection = state.current_code_review
    let artifactAbs: string
    let extra: string
    switch (params.kind) {
      case "plan":
        artifactAbs = planPath(root, state.run_id)
        extra =
          "Produce a full plan for the goal. Set phase_count in the plan header. Include vertical phases with acceptance criteria and verify commands."
        if (round > 1)
          extra += `\nAddress the review at \`${rel(planReviewPath(round - 1, root, state.run_id, state.plan_review_input?.attempt), root)}\`.`
        break
      case "plan_review":
        artifactAbs = planReviewPath(
          round,
          root,
          state.run_id,
          redeliver ? state.plan_review_input?.attempt : undefined,
        )
        extra = `Review plan at \`${plan}\`.\nWrite verdict front-matter.`
        break
      case "phase_package":
        artifactAbs = path.join(roundDir, "phase-package.md")
        extra = `Emit phase package for phase ${state.phase_index} only from approved plan \`${plan}\`.`
        if (isRework || (redeliver && rejection))
          extra += `\nRevise the phase ${state.phase_index} package \`${pkg}\` after code review \`${rejection}\`. Preserve approved-plan scope and address package findings.`
        break
      case "code":
        artifactAbs = path.join(roundDir, "coder-result.md")
        extra = `Implement phase package \`${pkg}\` only.`
        if (rejection) extra += `\nAddress the review at \`${rejection}\`.`
        break
      case "code_review": {
        // A delayed answer from an invalidated review must never approve new work.
        // A redelivery still belongs to its original round and attempt.
        const prior =
          redeliver && pendingArtifact
            ? path.posix.basename(path.posix.dirname(pendingArtifact))
            : ""
        const attempt =
          /^review-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(prior)
            ? prior
            : ""
        artifactAbs = redeliver
          ? path.join(roundDir, attempt, "code-review.md")
          : freshReviewPath(roundDir)
        const coder = rel(path.join(roundDir, "coder-result.md"), root)
        extra = `1) Compare phase package \`${pkg}\` to plan \`${plan}\`.\n2) Review code vs package.\n3) Check coder result \`${coder}\`.`
        break
      }
      case "pr_description":
        artifactAbs = prDescriptionPath(root, state.run_id)
        extra = `Write a PR description summarizing all phases of \`${plan}\`.`
        break
    }
    const instructions = params.task_markdown?.trim()
    if (instructions) extra += "\n\n" + instructions

    let packageDigest: string | undefined
    if (state.verify_format === "section") {
      if (params.kind === "phase_package") extra += "\n" + verifySectionHelp
      if (params.kind === "code" || params.kind === "code_review") {
        if (!state.current_phase_package)
          return yield* new GateRefused({
            gate: "phase_package",
            message: "No phase package has been accepted.",
          })
        const text = yield* fs.readProjectFile(root, abs(pkg, root))
        packageDigest = artifactFingerprint(pkg, text)
        const blocks = extractVerifyBlocks(
          parseFrontMatter(text)?.body ?? "",
          state.verify_format,
        )
        if (!blocks.length)
          return yield* new ArtifactInvalid({
            artifact: pkg,
            message: verifySectionHelp,
          })
        extra +=
          "\n\n## Checks selected for commit\n\n" +
          blocks.map(formatVerifyBlock).join("\n\n")
      }
    }

    let artifactRel = rel(artifactAbs, root)
    if (redeliver && artifactRel !== pendingArtifact) {
      return yield* new GateRefused({
        gate: "redelivery",
        message: "pending artifact is not the current phase and round target",
        details: {
          pending_artifact: pendingArtifact,
          expected_artifact: artifactRel,
          phase_index: state.phase_index,
          round,
        },
      })
    }

    // Resolve the brief BEFORE clear-before-dispatch. This block can refuse,
    // and the rename below is a mutation: refusing after it left the prior
    // artifact stranded at a timestamped .bak path, so a failed dispatch
    // quietly destroyed the artifact it was supposed to replace.
    //
    // The run's pinned root (stamped into state.json at `start`) comes
    // FIRST. A run must keep the brief version it started with — the live
    // install can be a newer checkout whose briefs describe a different
    // artifact layout, and silently swapping mid-run points the role's
    // instructions at one protocol while the run's gates expect another.
    // The live root is strictly a repair path: it is consulted only when
    // the pinned root has no brief at all, which is what a run stamped by
    // the broken bundled resolver looks like.
    const livePackageRoot = opts.packageRoot?.() ?? packageRoot()
    const briefCandidates = [
      ...new Set([
        path.join(state.package_root, "briefs", `${role}.md`),
        path.join(livePackageRoot, "briefs", `${role}.md`),
      ]),
    ]
    let briefAbs: string | null = null
    for (const candidate of briefCandidates) {
      if (yield* fs.exists(candidate)) {
        briefAbs = candidate
        break
      }
    }
    if (briefAbs == null) {
      // Refuse loudly here rather than launching a pane whose role will
      // stall on a missing file with no diagnostic from apnea.
      return yield* new GateRefused({
        gate: "brief",
        message:
          `no brief for role "${role}". Looked in ${briefCandidates.join(" and ")}. ` +
          `The package root could not be resolved — reinstall @naxodev/apnea, or start a fresh run if this one predates a move.`,
        details: { role, tried: briefCandidates },
      })
    }

    // Resolve the interactive command before mutating artifacts. Apnea never
    // falls back to a profile's oneshot command, even outside Herdr.
    const roleCmd = yield* config.resolveRoleCmd(cfg, role, "interactive")
    const profileIdentity = JSON.stringify([
      cfg.roles[role]?.profile ?? null,
      roleCmd,
    ])
    const profileFingerprint =
      "sha256:" + createHash("sha256").update(profileIdentity).digest("hex")

    // Apply the untracked-file limit before creating an isolated Git index.
    if (role === "reviewer") {
      state.reviewer_tree_fingerprint = yield* vcsSvc.treeFingerprint(
        root,
        state.vcs,
      )
    }

    if (params.kind === "plan_review") {
      const file = abs(plan, root)
      if (yield* fs.projectPathExists(root, file)) {
        const text = yield* fs.readProjectFile(root, file)
        const accepted = validateArtifactCompletion(
          "plan",
          parseFrontMatter(text),
          plan,
        )
        if (Result.isFailure(accepted)) return yield* accepted.failure
        if (!accepted.success)
          return yield* new ArtifactInvalid({
            artifact: plan,
            message: "Complete the plan before requesting review.",
          })
        const digest = artifactFingerprint(plan, text)
        const previous = state.plan_review_input
        const fresh =
          redeliver &&
          (state.invalidated_review === "plan_review" ||
            previous?.digest !== digest ||
            stateBeforeDispatch.reviewer_tree_fingerprint !==
              state.reviewer_tree_fingerprint)
        const attempt = fresh
          ? randomUUID()
          : redeliver
            ? previous?.attempt
            : undefined
        if (fresh) {
          artifactAbs = planReviewPath(round, root, state.run_id, attempt)
          artifactRel = rel(artifactAbs, root)
        }
        state.plan_review_input = { digest, ...(attempt ? { attempt } : {}) }
        state.phase_count_hint =
          accepted.success.frontmatter.phase_count ?? null
      } else {
        return yield* new ArtifactInvalid({
          artifact: plan,
          message: "Restore the plan before requesting review.",
        })
      }
    }

    if (params.kind === "code_review") {
      if (
        !packageDigest &&
        (yield* fs.projectPathExists(root, abs(pkg, root)))
      ) {
        packageDigest = artifactFingerprint(
          pkg,
          yield* fs.readProjectFile(root, abs(pkg, root)),
        )
        state.current_phase_package = pkg
      }
      if (!packageDigest)
        return yield* new ArtifactInvalid({
          artifact: pkg,
          message: "Restore the phase package before requesting review.",
        })
      const change = yield* vcsSvc.reviewFingerprint(root, state.vcs)
      const prior = state.review_inputs
      if (
        redeliver &&
        (state.invalidated_review === "code_review" ||
          !prior ||
          stateBeforeDispatch.reviewer_tree_fingerprint !==
            state.reviewer_tree_fingerprint ||
          prior.change !== change ||
          prior.phase_package !== packageDigest)
      ) {
        artifactAbs = freshReviewPath(roundDir)
        artifactRel = rel(artifactAbs, root)
      }
      state.review_inputs = { phase_package: packageDigest, change }
    }

    delete state.invalidated_review
    // clear-before-dispatch
    yield* fs.mkdirProject(root, path.dirname(artifactAbs))
    let backupAbs: string | null = null
    if (yield* fs.projectPathExists(root, artifactAbs)) {
      const backupMillis = yield* Clock.currentTimeMillis
      backupAbs = `${artifactAbs}.bak.${backupMillis}`
      yield* fs.renameProjectFile(root, artifactAbs, backupAbs)
    }

    const body = taskBody({
      kind: params.kind,
      role,
      goal: state.goal,
      artifactRel,
      briefAbs,
      extra,
    })

    let taskFileMillis = yield* Clock.currentTimeMillis
    let taskFile = path.join(
      tasksDir(root, state.run_id),
      `${params.kind}-p${state.phase_index}-r${round}-${taskFileMillis}.md`,
    )
    while (yield* fs.projectPathExists(root, taskFile)) {
      taskFileMillis += 1
      taskFile = path.join(
        tasksDir(root, state.run_id),
        `${params.kind}-p${state.phase_index}-r${round}-${taskFileMillis}.md`,
      )
    }
    yield* fs.writeProjectFile(root, taskFile, body)
    const taskRef = {
      task: rel(taskFile, root),
      artifact: artifactRel,
    }

    const prompt = [
      `You are the ${role}.`,
      `Read brief: ${briefAbs}`,
      `Read task: ${rel(taskFile, root)}`,
      `Write artifact exactly at: ${artifactRel}`,
      "Follow the brief. Do not invent paths. Do not commit. Do not edit .apnea/state.json.",
    ].join("\n")

    let launch: Record<string, unknown> = {
      mode: ROLE_MODE[role],
    }

    const rollbackLaunch = (restoreState = true) =>
      Effect.gen(function* () {
        const errors: string[] = []
        const attempt = (
          label: string,
          operation: Effect.Effect<void, unknown>,
        ) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(operation)
            if (Exit.isFailure(exit)) {
              errors.push(`${label}: ${Cause.pretty(exit.cause)}`)
            }
          })
        yield* attempt("remove task", fs.removeProjectFile(root, taskFile))
        yield* attempt(
          "remove replacement artifact",
          fs.removeProjectFile(root, artifactAbs),
        )
        if (backupAbs != null) {
          yield* attempt(
            "restore prior artifact",
            fs.renameProjectFile(root, backupAbs, artifactAbs),
          )
        }
        if (restoreState) {
          // Delivery rollback does not establish termination of acquired panes.
          if (state.acquired_panes?.length)
            stateBeforeDispatch.acquired_panes = structuredClone(
              state.acquired_panes,
            )
          yield* attempt(
            "restore workflow state",
            store.save(stateBeforeDispatch, root),
          )
        }
        return errors
      })

    const markPending = (
      launchedAt: number,
      delivery: "manual" | "interactive",
    ): void => {
      state.pending_artifact = artifactRel
      state.pending_role = role
      state.pending_delivery = delivery
      state.pending_started_at = launchedAt
      state.pending_deadline_ms = deadlineAfter(launchedAt, roleTimeoutMs)
      if (isRework) state.required_rework = null
      resetRecoveryLadder(state)
      state.last_error = null
    }

    // Persist ownership before crossing an external launch boundary. If this
    // process dies after Herdr accepts work, a retry must not start a duplicate.
    const preparedAt = yield* Clock.currentTimeMillis
    markPending(
      preparedAt,
      herdrAvailability === "unavailable" ? "manual" : "interactive",
    )
    state.pending_pane_id = null
    state.pending_pane_label = null
    const preparedState = yield* Effect.exit(store.save(state, root))
    if (Exit.isFailure(preparedState)) {
      const persistenceError = new HerdrError({
        message: `failed to persist pending dispatch before launch: ${Cause.pretty(preparedState.cause)}`,
      })
      const rollbackErrors = yield* rollbackLaunch(false)
      return yield* herdrAfterRollback(
        persistenceError,
        {
          task_attempted: taskRef.task,
          artifact: artifactRel,
        },
        rollbackErrors,
      )
    }

    if (herdrAvailability === "unavailable") {
      // Stamped here, not at the top of the workflow: `pending_started_at` is
      // the anchor for both the role's deadline and wait's liveness grace, so
      // it must mean "the role has the prompt", not "dispatch began".
      return ok(
        `task written (no Herdr). Launch ${role} yourself; then workflow_wait.`,
        {
          task: taskRef.task,
          artifact: artifactRel,
          round,
          step: state.step,
          launch,
          next: "workflow_wait",
        },
        // Not `nextAfter(state.step)`: a dispatch is now outstanding, and
        // `nextAfter` is step-derived so it cannot know that. Advertising
        // `dispatch_role` here would invite a second dispatch that orphans
        // this one's in-flight work and resets its deadline.
        ["workflow_wait"],
      )
    }

    // Interactive TUI: open harness, wait idle, submit pointer via pane run.
    const cmd = roleCmd
    const remembered = state.role_panes[role] ?? null
    const prefer =
      remembered?.profile_fingerprint === profileFingerprint ||
      remembered?.profile_fingerprint === profileIdentity
        ? remembered
        : null
    const recordPaneOwnership = (pane: RolePaneRef) => {
      state.acquired_panes ??= Object.values(state.role_panes).map((p) => ({
        pane_id: p.pane_id,
        label: p.label,
      }))
      if (!state.acquired_panes.some((p) => p.pane_id === pane.pane_id))
        state.acquired_panes.push({ pane_id: pane.pane_id, label: pane.label })
      state.pending_pane_id = pane.pane_id
      state.pending_pane_label = pane.label
      state.role_panes[role] = {
        pane_id: pane.pane_id,
        label: pane.label,
        profile_fingerprint: profileFingerprint,
      }
    }
    let acquisitionRollbackErrors: string[] | undefined
    const launched = yield* Effect.result(
      herdr.runInteractivePrompt(
        role,
        cmd,
        prompt,
        prefer,
        (pane) =>
          Effect.gen(function* () {
            recordPaneOwnership(pane)
            const persisted = yield* Effect.exit(store.save(state, root))
            if (Exit.isFailure(persisted)) {
              // Restore proven non-delivery while the adapter still masks
              // cancellation. A pending interruption can hide the typed failure.
              acquisitionRollbackErrors = yield* rollbackLaunch()
              return yield* new HerdrError({
                message: `failed to persist pane ownership before delivery: ${Cause.pretty(persisted.cause)}`,
              })
            }
          }),
        () =>
          Effect.gen(function* () {
            acquisitionRollbackErrors = yield* rollbackLaunch()
          }),
      ),
    )
    if (Result.isFailure(launched)) {
      const cleanupError = launched.failure.details?.pane_cleanup_error
      if (typeof cleanupError === "string") {
        stateBeforeDispatch.last_error = `Pane ${String(launched.failure.details?.pane_id)} cleanup failed: ${cleanupError}`
        // Acquisition may already have rolled back before Herdr attempted cleanup.
        if (acquisitionRollbackErrors !== undefined)
          yield* store.save(stateBeforeDispatch, root)
      }
      if (launched.failure.details?.delivery === "unknown") {
        const paneId = launched.failure.details.pane_id
        const paneLabel = launched.failure.details.pane_label
        // Only a pane-backed save actually preserves pending ownership; a
        // split failure never reached the state machine, so claiming
        // `pending_preserved` here would send operators to redeliver against
        // ownership that was never written.
        const preserved =
          typeof paneId === "string" && typeof paneLabel === "string"
        if (preserved) {
          recordPaneOwnership({ pane_id: paneId, label: paneLabel })
        }
        yield* store.save(state, root)
        return yield* new HerdrError({
          message: launched.failure.message,
          ...(launched.failure.command !== undefined
            ? { command: launched.failure.command }
            : {}),
          details: {
            ...(launched.failure.details ?? {}),
            task_attempted: taskRef.task,
            artifact: artifactRel,
            pending_preserved: preserved,
          },
        })
      }
      const rollbackErrors =
        acquisitionRollbackErrors ?? (yield* rollbackLaunch())
      return yield* herdrAfterRollback(
        launched.failure,
        {
          task_attempted: taskRef.task,
          artifact: artifactRel,
        },
        rollbackErrors,
      )
    }
    const r = launched.success
    launch = {
      mode: "interactive",
      pane_id: r.pane_id,
      label: r.label,
      reused: r.reused,
      executable: cmd[0],
      prompt,
      prompt_accepted: r.prompt_accepted,
      prompt_attempts: r.prompt_attempts,
      last_status: r.last_status ?? null,
    }
    recordPaneOwnership(r)

    // After the launch, not before it: `runInteractivePrompt` blocks in
    // `waitAgentReady` (up to 90s) plus prompt-submit retries. Anchoring at
    // the top of the workflow charged that startup against the role's own
    // deadline and burned wait's 12s liveness grace before the first poll.
    const launchedAt = yield* Clock.currentTimeMillis
    markPending(launchedAt, "interactive")
    yield* store.save(state, root)

    return ok(
      r.prompt_accepted
        ? `dispatched ${params.kind} → ${role} artifact=${artifactRel}`
        : `submitted ${params.kind} → ${role}. Prompt acceptance unconfirmed. Wait for ${artifactRel}.`,
      {
        task: taskRef.task,
        artifact: artifactRel,
        round,
        step: state.step,
        timeout_ms: roleTimeoutMs,
        launch,
        next: "workflow_wait",
      },
      // See the no-Herdr return above: one dispatch is outstanding, so
      // `workflow_wait` is the only call that moves this run forward.
      ["workflow_wait"],
    )
  })
