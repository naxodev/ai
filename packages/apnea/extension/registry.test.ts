import { describe, expect, test } from "bun:test"
import {
  OPERATIONS,
  executeOperation,
  findByTool,
  findByVerb,
  toolToVerb,
} from "./registry.ts"

describe("OPERATIONS", () => {
  test("pins the exact command set", () => {
    // Adding or renaming a command must be a deliberate edit here, not a
    // silent divergence between the Pi driver and the CLI.
    expect(OPERATIONS.map((o) => o.verb).sort()).toEqual([
      "abandon",
      "commit",
      "dispatch",
      "doctor",
      "finish",
      "history",
      "reset-rounds",
      "setup",
      "start",
      "status",
      "wait",
    ])
  })

  test("verbs are unique", () => {
    const verbs = OPERATIONS.map((o) => o.verb)
    expect(new Set(verbs).size).toBe(verbs.length)
  })

  test("tool names are unique among model-facing operations", () => {
    const tools = OPERATIONS.map((o) => o.tool).filter(
      (t): t is string => t !== null,
    )
    expect(new Set(tools).size).toBe(tools.length)
  })

  test("setup and reset-rounds are not model-facing", () => {
    // reset-rounds is human-only (TTY-gated); setup writes global config.
    // Exposing either as a Pi tool would let the orchestrator call it.
    expect(findByVerb("setup")?.tool).toBeNull()
    expect(findByVerb("reset-rounds")?.tool).toBeNull()
  })

  test("archiving and reset-rounds stay human-only", () => {
    expect(OPERATIONS.filter((o) => o.humanOnly).map((o) => o.verb)).toEqual([
      "abandon",
      "finish",
      "reset-rounds",
    ])
  })

  test("every model-facing operation carries a param schema", () => {
    for (const op of OPERATIONS) {
      if (op.tool !== null) expect(op.params).toBeDefined()
    }
  })

  test("every operation declares a usage string", () => {
    // `usage` is `readonly string` (not optional) on the Operation type so
    // this is also a compile-time guarantee; this is the runtime backstop
    // for the human-facing argument syntax helpText() renders — it's what
    // regressed silently when helpText() first went generated from
    // `summary` alone and dropped flags like `[--allow-dirty]`.
    for (const op of OPERATIONS) {
      expect(typeof op.usage).toBe("string")
    }
  })

  test("tool names map back to CLI verbs", () => {
    // This mapping is what renders `legal_next: ["dispatch_role"]` as
    // `apnea dispatch` for a CLI caller.
    expect(toolToVerb("dispatch_role")).toBe("dispatch")
    expect(toolToVerb("workflow_wait")).toBe("wait")
    expect(toolToVerb("workflow_reset_rounds")).toBeNull()
    expect(findByTool("workflow_status")?.verb).toBe("status")
  })

  test("start refuses a missing goal instead of throwing", async () => {
    // Regression guard for the registry owning the same validation
    // index.ts's execute() applies before calling workflowStart — without
    // it, action=start with no goal reaches slugify(undefined) downstream
    // and throws instead of returning a clean refusal.
    const result = await executeOperation("start", { action: "start" })
    expect(result).toEqual({
      ok: false,
      error: "goal is required when action=start",
    })
  })

  test("the model-facing start cannot bypass abandon confirmation", async () => {
    expect(findByVerb("abandon")?.tool).toBeNull()
    expect(
      await executeOperation("start", { action: "abandon" }),
    ).toMatchObject({ ok: false, error: "invalid parameters for start" })
  })

  test('rejects allow_dirty: "false" instead of treating it as enabled', async () => {
    const result = await executeOperation("start", {
      action: "start",
      goal: "validate inputs",
      allow_dirty: "false",
    })

    expect(result).toEqual({
      ok: false,
      error: "invalid parameters for start",
      data: {
        verb: "start",
        issues: [
          {
            path: "/allow_dirty",
            message: "must be boolean",
          },
        ],
      },
    })
  })

  test('rejects redeliver: "true" instead of bypassing pending ownership', async () => {
    const result = await executeOperation("dispatch", {
      kind: "plan",
      redeliver: "true",
    })

    expect(result).toMatchObject({
      ok: false,
      error: "invalid parameters for dispatch",
      data: {
        issues: [{ path: "/redeliver", message: "must be boolean" }],
      },
    })
  })

  test("rejects undeclared parameters instead of silently ignoring host drift", async () => {
    const result = await executeOperation("status", { bogus: true })

    expect(result).toMatchObject({
      ok: false,
      error: "invalid parameters for status",
    })
  })

  test.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects unsafe wait poll_ms=%s at the TypeBox boundary",
    async (poll_ms) => {
      const result = await executeOperation("wait", { poll_ms })
      expect(result).toMatchObject({
        ok: false,
        error: "invalid parameters for wait",
      })
    },
  )
})
