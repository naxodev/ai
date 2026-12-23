import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import {
  LEGAL_TOOLS,
  allowedKinds,
  nextAfter,
  stepAfterArtifact,
  toolAllowed,
} from "./state-machine.ts"

describe("state machine", () => {
  test("commit only legal in committing", () => {
    expect(LEGAL_TOOLS.committing).toContain("workflow_commit_phase")
    expect(LEGAL_TOOLS.coding).not.toContain("workflow_commit_phase")
  })

  test("status never missing", () => {
    for (const step of Object.keys(LEGAL_TOOLS)) {
      expect(LEGAL_TOOLS[step as keyof typeof LEGAL_TOOLS]).toContain(
        "workflow_status",
      )
    }
  })

  test("plan_review APPROVED → phase_packaging", () => {
    expect(stepAfterArtifact("plan_review", "APPROVED")).toBe("phase_packaging")
    expect(stepAfterArtifact("plan_review", "CHANGES_REQUIRED")).toBe(
      "planning",
    )
  })

  test("code_review APPROVED → committing", () => {
    expect(stepAfterArtifact("code_review", "APPROVED")).toBe("committing")
    expect(stepAfterArtifact("code_review", "CHANGES_REQUIRED")).toBe("coding")
    expect(
      stepAfterArtifact("code_review", "CHANGES_REQUIRED", "phase_package"),
    ).toBe("phase_packaging")
  })

  test("allowed kinds at plan_review include plan rework", () => {
    expect(allowedKinds("plan_review")).toContain("plan")
    expect(allowedKinds("coding")).toEqual(["code"])
  })

  test("toolAllowed succeeds for legal tool", () => {
    const r = toolAllowed("coding", "dispatch_role")
    expect(Result.isSuccess(r)).toBe(true)
  })

  test("toolAllowed fails with IllegalTool + legal list", () => {
    const r = toolAllowed("done", "dispatch_role")
    expect(Result.isFailure(r)).toBe(true)
    if (Result.isFailure(r)) {
      expect(r.failure._tag).toBe("IllegalTool")
      expect(r.failure.step).toBe("done")
      expect(r.failure.tool).toBe("dispatch_role")
      expect(r.failure.legal).toEqual(["workflow_status"])
    }
  })
})

describe("nextAfter", () => {
  const idle = {
    pending_commit: null,
    pending_artifact: null,
    pending_delivery: null,
    pending_pane_id: null,
    required_rework: null,
    rounds: {},
    phase_index: 1,
    phase_count_hint: null,
  }
  test("the review cap returns a human instruction without authorizing a tool", () => {
    expect(
      nextAfter(
        {
          ...idle,
          step: "planning",
          rounds: { plan_review: 1 },
          required_rework: "plan",
        },
        1,
      ),
    ).toEqual({ human_next: "apnea reset-rounds plan_review" })
  })
  test("omits status and reset-rounds from suggested next steps", () => {
    // legal_next is a suggestion an agent will follow literally. Suggesting
    // the read-only snapshot or the human-only cap reset would stall the loop.
    expect(nextAfter({ ...idle, step: "planning" })).toEqual({
      next: "dispatch_role",
      next_args: { kind: "plan" },
    })
  })

  test("a plan without a count asks which commit to run instead of inventing another phase", () => {
    const choice = nextAfter({ ...idle, step: "committing" })
    expect(choice.next).toBeUndefined()
    expect(choice.human_next).toContain("apnea commit --done")
  })
  test("recovery follows the saved final-phase decision even if the plan count differed", () => {
    const pending_commit = {
      id: "transaction",
      backend: "git" as const,
      phase_index: 1,
      message: "done",
      no_remaining_phases: true,
      verify_log: ".apnea/verify.log",
      branch: "refs/heads/apnea/demo",
      parent_commit: "a".repeat(40),
      tree_id: "b".repeat(40),
    }
    expect(
      nextAfter({
        ...idle,
        step: "committing",
        phase_count_hint: 3,
        pending_commit,
      }),
    ).toEqual({
      next: "workflow_commit_phase",
      next_args: { no_remaining_phases: true },
    })
  })

  test("an unowned legacy review explains the human recovery path without suggesting a refused redelivery", () => {
    for (const pending_delivery of [null, "interactive"] as const) {
      const next = nextAfter({
        ...idle,
        step: "plan_review",
        pending_artifact: ".apnea/artifacts/plan-review/round-1.md",
        pending_delivery,
        pending_pane_id: null,
        invalidated_review: "plan_review",
      })
      expect(next.human_next).toContain("apnea abandon")
      expect(next.human_next).not.toContain("--redeliver")
    }
  })
  test("done suggests nothing", () => {
    expect(nextAfter({ ...idle, step: "done" }).next).toBeUndefined()
  })
})
