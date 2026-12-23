import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Fiber, Result } from "effect"
import { TestClock } from "effect/testing"
import { HerdrError } from "../errors.ts"
import {
  type PromptProbes,
  cleanupFailedInteractiveLaunch,
  ensurePromptSubmitted,
  herdrCli,
  paneGet,
  paneReadRecentArgs,
  probeHerdrAvailability,
  resolveExecutable,
  requestPaneClose,
} from "./herdr.ts"
import { ProcessTimeoutError, type ProcessService } from "./process.ts"

const tmpDirs: string[] = []

afterEach(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  tmpDirs.length = 0
})

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "apnea-herdr-svc-"))
  tmpDirs.push(d)
  return d
}

describe("paneReadRecentArgs", () => {
  test("pins the shared 80-line recent-unwrapped text request", () => {
    expect(paneReadRecentArgs("pane-7")).toEqual([
      "pane",
      "read",
      "pane-7",
      "--source",
      "recent-unwrapped",
      "--lines",
      "80",
      "--format",
      "text",
    ])
  })
})

describe("resolveExecutable", () => {
  // Setup must find configured tools without relying on a separate `which`.
  test("resolves absolute executable paths and rejects missing ones", () => {
    const d = tmp()
    const bin = path.join(d, "fake-claude")
    fs.writeFileSync(bin, "#!/bin/sh\n")
    fs.chmodSync(bin, 0o755)
    expect(resolveExecutable(bin)).toBe(bin)
    expect(resolveExecutable(path.join(d, "missing"))).toBeNull()
  })

  test("resolves bare names via PATH", () => {
    const d = tmp()
    const bin = path.join(d, "mytool")
    fs.writeFileSync(bin, "#!/bin/sh\n")
    fs.chmodSync(bin, 0o755)
    expect(resolveExecutable("mytool", d)).toBe(bin)
    expect(resolveExecutable("mytool", "/no/such/bin")).toBeNull()
  })
})

describe("probeHerdrAvailability", () => {
  test("a stale claimed current pane is unavailable", () => {
    expect(
      probeHerdrAvailability(
        { HERDR_ENV: "1", HERDR_PANE_ID: "w1:gone" },
        () => ({ ok: false, raw: '{"error":{"code":"pane_not_found"}}' }),
      ),
    ).toBe("unavailable")
  })

  test("a valid current pane keeps Herdr available", () => {
    expect(
      probeHerdrAvailability(
        { HERDR_ENV: "1", HERDR_PANE_ID: "w1:live" },
        () => ({ ok: true, raw: "{}" }),
      ),
    ).toBe("available")
  })

  test("a genuine Herdr failure is not hidden as unavailability", () => {
    expect(() =>
      probeHerdrAvailability(
        { HERDR_ENV: "1", HERDR_PANE_ID: "w1:maybe" },
        () => ({ ok: false, raw: "connection refused" }),
      ),
    ).toThrow("failed to verify current Herdr pane")
  })
})

describe("Herdr process boundary", () => {
  test("abandon cannot close the invoking pane or guess it when unknown", async () => {
    const service: ProcessService = {
      runRaw: () => Effect.die("unexpected"),
      run: () => Effect.die("must refuse before subprocess"),
    }
    for (const current of ["owned", undefined]) {
      const result = await Effect.runPromise(
        Effect.result(requestPaneClose(service, "owned", current)),
      )
      expect(Result.isFailure(result)).toBe(true)
    }
  })

  test("abandon query failure preserves uncertainty and never closes", async () => {
    const calls: string[][] = []
    const service: ProcessService = {
      runRaw: () => Effect.die("unexpected"),
      run: (options) => {
        calls.push([...(options.args ?? [])])
        return Effect.fail(
          new ProcessTimeoutError(options.command, options.timeoutMs, "", ""),
        )
      },
    }
    const result = await Effect.runPromise(
      Effect.result(requestPaneClose(service, "owned", "invoking")),
    )
    expect(Result.isFailure(result)).toBe(true)
    expect(calls).toEqual([["pane", "get", "owned"]])
  })
  test("rejects malformed JSON even when Herdr exits zero", async () => {
    const processService: ProcessService = {
      runRaw: () => Effect.die("unexpected raw command"),
      run: () =>
        Effect.succeed({ exitCode: 0, stdout: "not-json\n", stderr: "" }),
    }
    const result = await Effect.runPromise(
      Effect.result(herdrCli(processService, ["pane", "get", "p1"])),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toContain("malformed JSON")
    }
  })

  test("rejects missing required pane output on exit zero", async () => {
    const processService: ProcessService = {
      runRaw: () => Effect.die("unexpected raw command"),
      run: () => Effect.succeed({ exitCode: 0, stdout: "{}\n", stderr: "" }),
    }
    const result = await Effect.runPromise(
      Effect.result(paneGet(processService, "p1")),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toContain("returned no pane")
    }
  })

  test("a failed pane input cannot expose the role command or echoed credentials", async () => {
    const service: ProcessService = {
      runRaw: () => Effect.die("unexpected"),
      run: () =>
        Effect.succeed({
          exitCode: 0,
          stdout: "invalid test-secret",
          stderr: "",
        }),
    }
    const result = await Effect.runPromise(
      Effect.result(
        herdrCli(service, ["pane", "run", "123", "app test-secret"], {
          mutation: true,
        }),
      ),
    )
    if (Result.isSuccess(result)) throw new Error("expected malformed reply")
    expect(result.failure.message).toContain("malformed JSON")
    expect(result.failure.message).not.toContain("test-secret")
    expect(result.failure.command).not.toContain("test-secret")
  })
  test("reports mutation timeout as unknown delivery", async () => {
    const processService: ProcessService = {
      runRaw: () => Effect.die("unexpected raw command"),
      run: (options) =>
        Effect.fail(
          new ProcessTimeoutError(options.command, options.timeoutMs, "", ""),
        ),
    }
    const result = await Effect.runPromise(
      Effect.result(
        herdrCli(processService, ["pane", "split"], { mutation: true }),
      ),
    )

    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.details?.delivery).toBe("unknown")
    }
  })
})

describe("ensurePromptSubmitted recovery", () => {
  /**
   * Fake probes whose reported status flips on *observed events* — a `sendKeys`
   * or a `run` — not on a poll count or a timer. Each ladder rung is defined by
   * "working only after X", so that is what the fake keys on.
   */
  function fakeProbes(opts: {
    workingAfter: "start" | "sendKeys" | "rerun" | "never"
    sendKeysFails?: boolean
  }) {
    const rec = { keys: [] as string[][], runs: [] as string[] }
    let sawSendKeys = false
    let runCount = 0
    const probes: PromptProbes = {
      status: () =>
        Effect.succeed(
          opts.workingAfter === "start"
            ? "working"
            : opts.workingAfter === "sendKeys"
              ? sawSendKeys
                ? "working"
                : "idle"
              : opts.workingAfter === "rerun" && runCount > 0
                ? "working"
                : "idle",
        ),
      sendKeys: (keys) =>
        opts.sendKeysFails
          ? Effect.fail(new HerdrError({ message: "pane is gone" }))
          : Effect.sync(() => {
              rec.keys.push(keys)
              sawSendKeys = true
            }),
      run: (text) =>
        Effect.sync(() => {
          rec.runs.push(text)
          runCount += 1
        }),
    }
    return { probes, rec }
  }

  /**
   * Run the ladder in virtual time. Production timings (2.5s settle, 12s
   * windows) then cost nothing, so the test exercises the real thresholds.
   */
  function drive(
    eff: Effect.Effect<
      {
        accepted: boolean
        attempts: number
        last_status?: string
      },
      HerdrError
    >,
  ) {
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(eff)
      yield* TestClock.adjust(120_000)
      return yield* Fiber.join(fiber)
    }).pipe(Effect.provide(TestClock.layer()))
  }

  test("accepted immediately: status is working from the start", async () => {
    const { probes } = fakeProbes({ workingAfter: "start" })
    const out = await Effect.runPromise(
      drive(ensurePromptSubmitted("p1", "go", { probes })),
    )
    expect(out).toEqual({ accepted: true, attempts: 1, last_status: "working" })
  })

  test("Escape/Enter recovery: idle until sendKeys, no re-submit", async () => {
    const { probes, rec } = fakeProbes({ workingAfter: "sendKeys" })
    const out = await Effect.runPromise(
      drive(ensurePromptSubmitted("p1", "go", { probes })),
    )
    expect(out.attempts).toBe(2)
    expect(out.accepted).toBe(true)
    expect(rec.keys).toEqual([["Escape"], ["Enter"]])
    expect(rec.runs).toEqual([])
  })

  test("full re-submit: idle until run, Escape/Enter then Escape+run", async () => {
    const { probes, rec } = fakeProbes({ workingAfter: "rerun" })
    const out = await Effect.runPromise(
      drive(ensurePromptSubmitted("p1", "go", { probes })),
    )
    expect(out.attempts).toBe(3)
    expect(out.accepted).toBe(true)
    expect(rec.runs).toEqual(["go"])
    expect(rec.keys).toEqual([["Escape"], ["Enter"], ["Escape"]])
  })

  test("never accepted: pane stays idle through the whole ladder", async () => {
    const { probes } = fakeProbes({ workingAfter: "never" })
    const out = await Effect.runPromise(
      drive(ensurePromptSubmitted("p1", "go", { probes })),
    )
    expect(out).toEqual({ accepted: false, attempts: 3, last_status: "idle" })
  })

  // The `*Sync` helpers throw, and a throw inside Effect.gen is a *defect* —
  // Effect.ignore/Effect.option pass defects straight through. If recovery
  // dies here, dispatch_role aborts before `store.save`, so the role agent
  // runs with the prompt while the run has no pending_artifact: workflow_wait
  // then refuses and an explicit redelivery renames the produced artifact.
  test("a dead pane during recovery reports accepted:false instead of dying", async () => {
    const { probes, rec } = fakeProbes({
      workingAfter: "never",
      sendKeysFails: true,
    })
    const out = await Effect.runPromise(
      drive(ensurePromptSubmitted("p1", "do the thing", { probes })),
    )
    expect(out.accepted).toBe(false)
    expect(out.attempts).toBe(3)
    expect(rec.runs).toEqual([])
  })
})

describe("interactive launch cleanup", () => {
  test("closes a new pane after definite pre-delivery failure", async () => {
    const closed: string[] = []
    const result = await Effect.runPromise(
      Effect.result(
        cleanupFailedInteractiveLaunch(
          new HerdrError({ message: "harness launch failed" }),
          "pane-new",
          (paneId) => Effect.sync(() => closed.push(paneId)),
        ),
      ),
    )
    expect(closed).toEqual(["pane-new"])
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toBe("harness launch failed")
      expect(result.failure.details).toMatchObject({
        delivery: "not_delivered",
        pane_cleanup: "closed",
      })
    }
  })

  test("preserves the launch error when closing the new pane also fails", async () => {
    const result = await Effect.runPromise(
      Effect.result(
        cleanupFailedInteractiveLaunch(
          new HerdrError({ message: "harness launch failed" }),
          "pane-new",
          () => Effect.fail(new HerdrError({ message: "pane close failed" })),
        ),
      ),
    )
    expect(Result.isFailure(result)).toBe(true)
    if (Result.isFailure(result)) {
      expect(result.failure.message).toBe("harness launch failed")
      expect(result.failure.details).toMatchObject({
        pane_cleanup: "failed",
        pane_cleanup_error: "pane close failed",
      })
    }
  })
})

describe("clock purity", () => {
  // Deadlines paired with Effect.sleep must read the Clock: a wall-clock
  // deadline never elapses under TestClock, so the loop would hang instead
  // of failing loudly. waitAgentReady is not otherwise reachable in tests.
  test("herdr.ts has no Date.now() deadlines", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "herdr.ts"), "utf8")
    const code = src
      .split("\n")
      .filter((line) => {
        const t = line.trim()
        return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*")
      })
      .join("\n")
    expect(code).not.toContain("Date.now(")
  })
})
