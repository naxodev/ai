import { describe, expect, test } from "bun:test"
import { DISPATCH_KINDS } from "../domain/state-machine.ts"
import { OPERATIONS } from "../registry.ts"
import { buildParams, executeWithSignals, type SignalTarget } from "./main.ts"
import { parseOperationArgs } from "./parse.ts"

/** Runs argv through the same tokenizer the CLI uses before handing off to
 * `buildParams`, so these tests exercise the real flag/positional split. */
function build(verb: string, action: string | null, argv: string[]) {
  const parsed = parseOperationArgs(action ?? verb, argv, { surface: "cli" })
  if (!parsed.ok) return parsed
  return buildParams(
    verb,
    action,
    parsed.flags,
    parsed.values,
    parsed.positional,
  )
}

describe("buildParams: argument shape per verb", () => {
  test("setup", () => {
    expect(
      build("setup", null, ["--project", "--force", "--agents-md"]),
    ).toEqual({
      ok: true,
      params: { project: true, force: true, agents_md: true },
    })
  })

  test("start", () => {
    expect(
      build("start", null, [
        "fix",
        "the",
        "bug",
        "--slug=my-run",
        "--allow-dirty",
      ]),
    ).toEqual({
      ok: true,
      params: {
        action: "start",
        goal: "fix the bug",
        slug: "my-run",
        allow_dirty: true,
      },
    })
  })

  test("dispatch", () => {
    const kind = DISPATCH_KINDS[0]
    expect(build("dispatch", null, [kind, "--rework", "--redeliver"])).toEqual({
      ok: true,
      params: { kind, rework: true, redeliver: true },
    })
  })

  test("wait", () => {
    expect(build("wait", null, ["--poll=1000", "--budget=200000"])).toEqual({
      ok: true,
      params: { poll_ms: 1000, budget_ms: 200000 },
    })
  })

  test("commit", () => {
    expect(build("commit", null, ["--done", "wrap", "up"])).toEqual({
      ok: true,
      params: { message: "wrap up", no_remaining_phases: true },
    })
  })

  test("status takes no arguments", () => {
    expect(build("status", null, [])).toEqual({ ok: true, params: {} })
  })

  test("reset-rounds", () => {
    expect(build("reset-rounds", null, ["plan_review"])).toEqual({
      ok: true,
      params: { gate: "plan_review" },
    })
  })
})

describe("CLI operation signals", () => {
  test("SIGINT aborts the current operation and listeners are removed", async () => {
    const listeners = new Map<string, Set<() => void>>()
    const target = {
      on: (signal: "SIGINT" | "SIGTERM", listener: () => void) => {
        const set = listeners.get(signal) ?? new Set()
        set.add(listener)
        listeners.set(signal, set)
      },
      off: (signal: "SIGINT" | "SIGTERM", listener: () => void) => {
        listeners.get(signal)?.delete(listener)
      },
    }
    let received: AbortSignal | undefined
    const running = executeWithSignals(
      async (_verb, _params, hooks) => {
        received = hooks?.signal
        await new Promise<void>((resolve) =>
          hooks?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          }),
        )
        return { ok: false, error: "aborted" }
      },
      "commit",
      {},
      target,
    )

    for (const listener of listeners.get("SIGINT") ?? []) listener()
    await running

    expect(received?.aborted).toBe(true)
    expect(listeners.get("SIGINT")?.size).toBe(0)
    expect(listeners.get("SIGTERM")?.size).toBe(0)
  })

  test("a second Ctrl+C force-exits even when the operation stopped observing the abort", async () => {
    const listeners = new Map<"SIGINT" | "SIGTERM", Set<() => void>>()
    const target: SignalTarget = {
      on: (signal: "SIGINT" | "SIGTERM", listener: () => void) => {
        const set = listeners.get(signal) ?? new Set()
        set.add(listener)
        listeners.set(signal, set)
      },
      off: (signal: "SIGINT" | "SIGTERM", listener: () => void) => {
        listeners.get(signal)?.delete(listener)
      },
    }
    const exits: number[] = []
    // Hold the operation after abort to simulate a stuck finalizer. The test
    // releases and joins it after verifying the forced-exit path.
    const finalizer = Promise.withResolvers<void>()
    const running = executeWithSignals(
      async (_verb, _params, hooks) => {
        await new Promise<void>((resolve) => {
          hooks?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          })
        })
        await finalizer.promise
        return { ok: true, message: "" }
      },
      "wait",
      {},
      target,
      (code) => exits.push(code),
    )

    const fire = (signal: "SIGINT" | "SIGTERM") => {
      for (const listener of [...(listeners.get(signal) ?? [])]) listener()
    }
    try {
      fire("SIGINT")
      expect(exits).toEqual([])
      fire("SIGINT")
      expect(exits).toEqual([130])
    } finally {
      finalizer.resolve()
      await running
    }
  })
})

describe("buildParams: every registry verb is routed, not defaulted", () => {
  // `buildParams`'s `default: return { ok: false }` is exactly what a new
  // OPERATIONS entry with no matching `case` falls through to — the
  // registry exists so the CLI, `/apnea`, and Pi tools can't drift apart,
  // but nothing stops someone adding a verb here without adding its case.
  // Valid args per verb below drive every real switch case to its `ok: true`
  // path; `default` returns the bare `{ ok: false }` shape (no `message`),
  // which no real case ever returns — so this fails immediately if a verb's
  // case is missing, deleted, or silently falls through. (Comment out any
  // one `case` in `buildParams` and the matching test below turns red.)
  const VALID_ARGV: Record<string, string[]> = {
    abandon: [],
    finish: [],
    history: [],
    doctor: [],
    setup: [],
    start: ["fix", "the", "bug"],
    dispatch: [DISPATCH_KINDS[0]],
    wait: [],
    commit: [],
    status: [],
    "reset-rounds": ["plan_review"],
  }

  for (const op of OPERATIONS) {
    test(`"${op.verb}" reaches a real case`, () => {
      const argv = VALID_ARGV[op.verb]
      expect(
        argv,
        `no VALID_ARGV entry for verb "${op.verb}" — add one so this test covers it`,
      ).toBeDefined()
      const result = build(op.verb, null, argv ?? [])
      // The default fallthrough's exact shape — catches drift even if a
      // future case starts returning `ok: false` for some other reason.
      expect(result).not.toEqual({ ok: false })
      expect(result.ok).toBe(true)
    })
  }
})

describe("resume and dedicated abandon routing", () => {
  // main() looks up findByVerb("start") for both, then passes the literal
  // verb through as `action` — this is the seam that makes that translation
  // correct instead of accidentally re-running a fresh `start`.
  test("resume", () => {
    expect(build("start", "resume", [])).toEqual({
      ok: true,
      params: { action: "resume" },
    })
  })

  test("abandon", () => {
    expect(
      build("abandon", null, [
        "--confirm=state-token",
        "--stopped-work",
        "--acknowledge-corrupt",
      ]),
    ).toEqual({
      ok: true,
      params: {
        confirm: "state-token",
        stopped_work: true,
        acknowledge_corrupt: true,
        stop_panes: undefined,
      },
    })
  })
})

describe("missing required positional refuses instead of guessing", () => {
  test("start with no goal", () => {
    expect(build("start", null, ["--allow-dirty"]).ok).toBe(false)
  })

  test("dispatch with no kind", () => {
    expect(build("dispatch", null, []).ok).toBe(false)
  })

  test("dispatch with an unknown kind", () => {
    expect(build("dispatch", null, ["not-a-kind"]).ok).toBe(false)
  })

  test("reset-rounds with no gate", () => {
    expect(build("reset-rounds", null, []).ok).toBe(false)
  })
})

describe("wait: --timeout is an alias for --budget", () => {
  test("timeout alone sets budget_ms", () => {
    expect(build("wait", null, ["--timeout=60000"])).toEqual({
      ok: true,
      params: { poll_ms: undefined, budget_ms: 60000 },
    })
  })

  test("conflicting aliases are refused", () => {
    expect(build("wait", null, ["--budget=1000", "--timeout=2000"]).ok).toBe(
      false,
    )
  })
})

describe("wait: an invalid numeric flag is refused, not silently defaulted", () => {
  // `apnea wait --budget=abc` used to fall back to the default budget and
  // exit 0/3 as though nothing were wrong. A scripting agent needs a signal
  // on its own typo, not a quietly-wrong value.
  test("invalid --budget names the flag and the bad value", () => {
    const r = build("wait", null, ["--budget=abc"])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain("--budget=abc")
  })

  test("invalid --poll names the flag and the bad value", () => {
    const r = build("wait", null, ["--poll=nope"])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain("--poll=nope")
  })

  test("invalid --timeout names the flag and the bad value", () => {
    const r = build("wait", null, ["--timeout=soon"])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain("--timeout=soon")
  })

  test("empty --budget= is refused, not treated as a default", () => {
    expect(build("wait", null, ["--budget="]).ok).toBe(false)
  })
})
