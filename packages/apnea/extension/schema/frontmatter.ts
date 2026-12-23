import {
  extractVerifyBlocks,
  verifySectionHelp,
} from "../domain/verify-commands.ts"
import { Result, Schema } from "effect"
import { asVerdict, isCompleteArtifact } from "../domain/frontmatter.ts"
import {
  stepAfterArtifact,
  type DispatchKind,
} from "../domain/state-machine.ts"
import type { FrontMatter, ReworkTarget, Step } from "../domain/types.ts"
import { ArtifactInvalid } from "../errors.ts"

const VerdictSchema = Schema.Literals(["APPROVED", "CHANGES_REQUIRED"] as const)
const ReworkTargetSchema = Schema.Literals(["code", "phase_package"] as const)

/**
 * Schema for the parsed front-matter result shape (after the line parser).
 * Consumed by wait in Phase 4.
 */
export const FrontMatterResultSchema = Schema.Struct({
  status: Schema.String,
  phase_count: Schema.optional(Schema.Number),
  verdict: Schema.optional(VerdictSchema),
  nits: Schema.optional(Schema.String),
  rework: Schema.optional(ReworkTargetSchema),
  progress: Schema.optional(Schema.Literals(["advanced", "stalled"] as const)),
})

export type FrontMatterResult = typeof FrontMatterResultSchema.Type

export type AcceptedArtifactCompletion = {
  frontmatter: FrontMatterResult
  next: Step
  rework: ReworkTarget | undefined
}

export function decodeFrontMatterResult(
  raw: unknown,
  artifact = "artifact",
): Result.Result<FrontMatterResult, ArtifactInvalid> {
  const decoded = Schema.decodeUnknownResult(FrontMatterResultSchema)(raw)
  if (Result.isFailure(decoded)) {
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message: decoded.failure.message,
      }),
    )
  }
  return Result.succeed(decoded.success)
}

/** Shared acceptance boundary for wait advancement and redelivery refusal. */
export function validateArtifactCompletion(
  kind: DispatchKind,
  fm: FrontMatter | null,
  artifact = "artifact",
  verifyFormat?: "section",
): Result.Result<AcceptedArtifactCompletion | null, ArtifactInvalid> {
  const requireVerdict = kind === "plan_review" || kind === "code_review"
  // A writer can finish the header before publishing the actual work.
  if (!fm?.body.trim()) return Result.succeed(null)
  if (fm.duplicateField)
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message: `Write ${fm.duplicateField} only once in the artifact header.`,
      }),
    )
  if (
    kind === "phase_package" &&
    fm.status === "done" &&
    verifyFormat === "section" &&
    !extractVerifyBlocks(fm.body, verifyFormat).length
  )
    return Result.fail(
      new ArtifactInvalid({ artifact, message: verifySectionHelp }),
    )
  if (
    fm.status === "done" &&
    requireVerdict &&
    fm.verdict !== undefined &&
    !asVerdict(fm.verdict)
  ) {
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message:
          "verdict must be APPROVED or CHANGES_REQUIRED on its own line. Put explanations in the body.",
      }),
    )
  }
  if (!isCompleteArtifact(fm, { requireVerdict })) return Result.succeed(null)
  if (
    kind === "pr_description" &&
    (fm.verdict !== undefined || fm.nits !== undefined)
  )
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message: "Omit review fields from a PR description.",
      }),
    )

  if (
    fm.rework !== undefined &&
    (kind !== "code_review" || fm.verdict !== "CHANGES_REQUIRED")
  ) {
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message:
          "rework is valid only on a code_review artifact with verdict CHANGES_REQUIRED",
      }),
    )
  }

  if (
    fm.progress !== undefined &&
    (kind !== "code_review" || fm.verdict !== "CHANGES_REQUIRED")
  )
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message: "Only a rejected code review can assess progress.",
      }),
    )
  const count = kind === "plan" ? fm.phase_count : undefined
  if (
    count !== undefined &&
    (!/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count)))
  )
    return Result.fail(
      new ArtifactInvalid({
        artifact,
        message:
          "Write phase_count once as a positive whole number that matches the plan.",
      }),
    )
  const decoded = decodeFrontMatterResult(
    {
      status: fm.status,
      ...(count !== undefined ? { phase_count: Number(count) } : {}),
      ...(requireVerdict ? { verdict: fm.verdict } : {}),
      nits: fm.nits,
      progress: fm.progress,
      ...(kind === "code_review" && fm.rework ? { rework: fm.rework } : {}),
    },
    artifact,
  )
  if (Result.isFailure(decoded)) return Result.fail(decoded.failure)

  const rework = kind === "code_review" ? decoded.success.rework : undefined
  const next = stepAfterArtifact(kind, fm.verdict, rework)
  if (typeof next === "object") {
    return Result.fail(new ArtifactInvalid({ artifact, message: next.error }))
  }
  return Result.succeed({
    frontmatter: decoded.success,
    next,
    rework,
  })
}
