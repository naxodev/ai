import { resetRoundsWorkflow } from "./reset.ts"
import { Effect, Exit, Fiber, Latch, Layer, Result } from "effect"
import { TestClock } from "effect/testing"
import { describe, expect, test } from "bun:test"
import { statePath } from "../domain/paths.ts"
import type { ApneaConfig, RunState } from "../domain/types.ts"
import { HerdrError, VcsError, toToolResult } from "../errors.ts"
import { expectFailure } from "../test/expect-failure.ts"
import { fakeConfigLayer } from "../test/fake-config.ts"
import { makeFakeFileSystem } from "../test/fake-file-system.ts"
import { fakeHerdrLayer } from "../test/fake-herdr.ts"
import { fakeVcsLayer } from "../test/fake-vcs.ts"
import { itEffect } from "../test/it-effect.ts"
import { RunStoreLive } from "../services/run-store.ts"
import { HerdrLive, makeHerdrLive } from "../services/herdr.ts"
import {
  Process,
  ProcessExitError,
  type ProcessService,
} from "../services/process.ts"
import {
  applyProjectConfig,
  decodeGlobalConfig,
  decodeProjectConfig,
} from "../schema/config.ts"
import { briefFiles, planFixture, reviewedPlan } from "../test/briefs.ts"
import { dispatchWorkflow } from "./dispatch.ts"
import { waitWorkflow } from "./wait.ts"
import { abandonWorkflow } from "./abandon.ts"

const ROOT = "/proj"

function expectRollbackRetainingPane(
  fakeFs: ReturnType<typeof makeFakeFileSystem>,
  before: Map<string, string>,
  paneId: string,
) {
  const restored = savedState(fakeFs)
  expect(restored.acquired_panes).toEqual([
    { pane_id: paneId, label: expect.any(String) },
  ])
  expect({ ...restored, acquired_panes: undefined }).toEqual({
    ...JSON.parse(before.get(statePath(ROOT)) ?? "{}"),
    acquired_panes: undefined,
  })
  const expected = new Map(before)
  expected.set(statePath(ROOT), fakeFs.files.get(statePath(ROOT)) ?? "")
  expect(fakeFs.files).toEqual(expected)
}

function withHerdrEnvironment<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = {
        enabled: process.env.HERDR_ENV,
        pane: process.env.HERDR_PANE_ID,
      }
      process.env.HERDR_ENV = "1"
      process.env.HERDR_PANE_ID = "parent-pane"
      return previous
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        if (previous.enabled === undefined) delete process.env.HERDR_ENV
        else process.env.HERDR_ENV = previous.enabled
        if (previous.pane === undefined) delete process.env.HERDR_PANE_ID
        else process.env.HERDR_PANE_ID = previous.pane
      }),
  )
}

const INTERACTIVE_CFG: ApneaConfig = {
  profiles: { pi: { cmd_interactive: ["pi"], cmd_oneshot: ["pi", "-p"] } },
  roles: {
    planner: { profile: "pi" },
    reviewer: { profile: "pi" },
    coder: { profile: "pi" },
  },
  review_round_cap: 3,
  timeouts_ms: { verify: 900_000 },
}

function liveHerdrLayer(
  fakeFs: ReturnType<typeof makeFakeFileSystem>,
  processService: ProcessService,
  herdr = HerdrLive,
) {
  return Layer.mergeAll(
    Layer.provideMerge(RunStoreLive, fakeFs.layer),
    fakeConfigLayer(INTERACTIVE_CFG),
    fakeVcsLayer().layer,
    herdr.pipe(
      Layer.provide(Layer.succeed(Process, Process.of(processService))),
    ),
    TestClock.layer(),
  )
}

/** Apnea dispatch cannot use a profile that only supports oneshot workflows. */
const NO_INTERACTIVE_CFG: ApneaConfig = {
  ...INTERACTIVE_CFG,
  profiles: { pi: { cmd_oneshot: ["pi", "-p"] } },
}

function baseState(overrides: Partial<RunState> = {}): RunState {
  return {
    version: 2,
    slug: "ex",
    step: "planning",
    phase_index: 1,
    phase_count_hint: null,
    rounds: {},
    vcs: "jj",
    allow_dirty: false,
    goal: "goal text",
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
    package_root: "/pkg",
    reviewer_tree_fingerprint: null,
    current_phase_package: null,
    current_code_review: null,
    required_rework: null,
    pending_commit: null,
    ...overrides,
  }
}

function seedFs(state: RunState, files: Record<string, string> = {}) {
  return makeFakeFileSystem({
    [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
    ...briefFiles("/pkg"),
    ...files,
  })
}

function layerOf(
  fakeFs: ReturnType<typeof makeFakeFileSystem>,
  opts: {
    vcs?: Parameters<typeof fakeVcsLayer>[0]
    cfg?: Parameters<typeof fakeConfigLayer>[0]
    herdr?: Parameters<typeof fakeHerdrLayer>[0]
  } = {},
) {
  const vcs = fakeVcsLayer(opts.vcs ?? {})
  const cfg = fakeConfigLayer(opts.cfg ?? {})
  const herdr = fakeHerdrLayer(opts.herdr ?? {})
  const layer = Layer.mergeAll(
    Layer.provideMerge(RunStoreLive, fakeFs.layer),
    cfg,
    vcs.layer,
    herdr.layer,
    TestClock.layer(),
  )
  return { layer, vcs: vcs.recorder, herdr: herdr.recorder, fakeFs }
}

function savedState(fakeFs: ReturnType<typeof makeFakeFileSystem>): RunState {
  return JSON.parse(fakeFs.files.get(statePath(ROOT))!) as RunState
}

function taskFiles(fakeFs: ReturnType<typeof makeFakeFileSystem>): string[] {
  return [...fakeFs.files.keys()].filter((file) =>
    file.includes("/.apnea/tasks/"),
  )
}

/** Runs dispatchWorkflow against a TestClock pinned to nowMs. */
async function runDispatch(
  params: Parameters<typeof dispatchWorkflow>[0],
  opts: {
    nowMs: number
    cfg?: ApneaConfig
    herdr?: Parameters<typeof fakeHerdrLayer>[0]
  },
): Promise<RunState> {
  const fsFake = seedFs(baseState({ step: "planning" }))
  const { layer, fakeFs } = layerOf(fsFake, {
    herdr: opts.herdr ?? {
      enabled: true,
      interactive: {
        pane_id: "pane-1",
        label: "apnea:planner:fake",
        reused: false,
        prompt_accepted: true,
        prompt_attempts: 1,
        last_status: "working",
      },
    },
    cfg: opts.cfg ?? {
      profiles: { pi: { cmd_interactive: ["pi"] } },
      roles: {
        planner: { profile: "pi" },
        reviewer: { profile: "pi" },
        coder: { profile: "pi" },
      },
      review_round_cap: 3,
      timeouts_ms: { planning: 1_500_000 },
    },
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(opts.nowMs)
      yield* dispatchWorkflow(params, ROOT)
    }).pipe(Effect.provide(layer)),
  )
  return savedState(fakeFs)
}

describe("dispatchWorkflow (fake layers)", () => {
  itEffect("namespaced plan rework points to the exact rejected review", () => {
    const run_id = "11111111-1111-4111-8111-111111111111"
    const review = `.apnea/runs/${run_id}/artifacts/plan-review/round-2.md`
    const fakeFs = seedFs(
      baseState({
        run_id,
        step: "plan_review",
        rounds: { plan_review: 2 },
        pending_artifact: review,
        pending_role: "reviewer",
      }),
      {
        [`${ROOT}/${review}`]:
          "---\nstatus: done\nverdict: CHANGES_REQUIRED\n---\nFix the acceptance criteria.",
      },
    )
    const { layer } = layerOf(fakeFs, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      yield* waitWorkflow({}, ROOT)
      expect(savedState(fakeFs).required_rework).toBe("plan")
      const result = yield* dispatchWorkflow(
        { kind: "plan", task_markdown: "Extra instructions" },
        ROOT,
      )
      if (!result.ok) throw new Error("plan rework refused")
      const task = fakeFs.files.get(`${ROOT}/${String(result.data?.task)}`)
      expect(task).toContain("Extra instructions")
      expect(task).toContain(review)
      expect(task).not.toContain(".apnea/artifacts/")
      expect(task).not.toContain("plan-review/round-3.md")
    }).pipe(Effect.provide(layer))
  })
  for (const kind of ["code", "phase_package", "code_review"] as const) {
    itEffect(
      `custom ${kind} instructions cannot hide the package or rework source`,
      () => {
        const pkg = ".apnea/artifacts/phase-01/round-1/phase-package.md"
        const rejection = ".apnea/artifacts/phase-01/round-1/code-review.md"
        const fake = seedFs(
          baseState({
            step:
              kind === "code"
                ? "coding"
                : kind === "phase_package"
                  ? "phase_packaging"
                  : "code_review",
            current_code_review: rejection,
            current_phase_package: pkg,
            required_rework: kind === "code_review" ? null : kind,
          }),
          { [ROOT + "/" + pkg]: "Original package" },
        )
        const { layer } = layerOf(fake, { herdr: { enabled: false } })
        return Effect.gen(function* () {
          const result = yield* dispatchWorkflow(
            { kind, task_markdown: "User priorities" },
            ROOT,
          )
          const task = fake.files.get(`${ROOT}/${String(result.data?.task)}`)
          expect(task).toContain("User priorities")
          expect(task).toContain(pkg)
          if (kind === "code_review") expect(task).toContain("coder-result.md")
          else expect(task).toContain(rejection)
        }).pipe(Effect.provide(layer))
      },
    )
  }

  itEffect(
    "a rejected untracked tree must not be staged before the byte limit check",
    () => {
      const pkg = ".apnea/artifacts/phase-01/round-1/phase-package.md"
      const fs = seedFs(
        baseState({
          step: "code_review",
          vcs: "git",
          current_phase_package: pkg,
        }),
        { [`${ROOT}/${pkg}`]: "phase" },
      )
      const { layer, vcs } = layerOf(fs, {
        vcs: {
          treeCheck: Effect.fail(
            new VcsError({
              message: "untracked fingerprint byte limit exceeded",
            }),
          ),
        },
      })
      return Effect.gen(function* () {
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "code_review" }, ROOT),
        )
        expectFailure(result, "VcsError")
        expect(vcs.reviewChecks).toHaveLength(0)
        expect(savedState(fs).pending_artifact).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )
  itEffect("wrong step → IllegalTool", () => {
    const fsFake = seedFs(baseState({ step: "committing" }))
    const { layer } = layerOf(fsFake)
    return Effect.gen(function* () {
      const r = yield* Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT))
      expectFailure(r, "IllegalTool")
    }).pipe(Effect.provide(layer))
  })

  itEffect(
    "kind not legal for step → IllegalKind carries the allowed set",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer } = layerOf(fsFake)
      return Effect.gen(function* () {
        const r = yield* Effect.result(dispatchWorkflow({ kind: "code" }, ROOT))
        const e = expectFailure(r, "IllegalKind")
        expect(e.allowed).toEqual(["plan"])
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "no-herdr path writes the task file and sets pending fields with pending_pane_id null",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer, fakeFs } = layerOf(fsFake, {
        herdr: { enabled: false },
      })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(result.ok).toBe(true)
        if (result.ok) {
          expect(result.data?.next).toBe("workflow_wait")
          const taskPath = String(result.data?.task)
          expect(fakeFs.files.has(`${ROOT}/${taskPath}`)).toBe(true)
        }
        const saved = savedState(fakeFs)
        // An operator must be able to launch the role by hand — a stray
        // pane id here would point at a pane Herdr never opened.
        expect(saved.pending_artifact).toBe(".apnea/artifacts/plan.md")
        expect(saved.pending_role).toBe("planner")
        expect(saved.pending_pane_id).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "no-herdr dispatch's legal_next omits dispatch_role — a dispatch is already outstanding",
    () => {
      // `nextAfter(state.step)` would return ["dispatch_role", "workflow_wait"]
      // at step=planning: it is step-derived and has no idea a dispatch is
      // in flight. An agent following legal_next literally would fire a
      // second dispatch that overwrites pending_artifact/pending_role and
      // orphans the first role's in-flight work.
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(result.ok).toBe(true)
        expect(result.legal_next).toEqual(["workflow_wait"])
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "required code rework advances when the deprecated flag is omitted",
    () => {
      const fsFake = seedFs(
        baseState({
          step: "coding",
          rounds: { "phase-01/code_review": 2 },
          required_rework: "code",
        }),
      )
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "code" }, ROOT)
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.data?.round).toBe(3)
        expect(savedState(fakeFs).rounds["phase-01/code_review"]).toBe(3)
        expect(savedState(fakeFs).required_rework).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "a non-rework code dispatch does not bump the round (round inflation would burn the cap)",
    () => {
      const fsFake = seedFs(
        baseState({ step: "coding", rounds: { "phase-01/code_review": 2 } }),
      )
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "code" }, ROOT)
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.data?.round).toBe(2)
        expect(savedState(fakeFs).rounds["phase-01/code_review"]).toBe(2)
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect("rework:true without persisted ownership refuses", () => {
    const state = baseState({ step: "planning" })
    const fsFake = seedFs(state)
    const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      const result = yield* Effect.result(
        dispatchWorkflow({ kind: "plan", rework: true }, ROOT),
      )
      const error = expectFailure(result, "GateRefused")
      expect(error.gate).toBe("rework")
      expect(savedState(fakeFs)).toEqual(state)
      expect(taskFiles(fakeFs)).toEqual([])
    }).pipe(Effect.provide(layer))
  })

  itEffect("round over review_round_cap → GateRefused round_cap", () => {
    const fsFake = seedFs(
      baseState({ step: "coding", rounds: { "phase-01/code_review": 4 } }),
    )
    const { layer } = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      const r = yield* Effect.result(dispatchWorkflow({ kind: "code" }, ROOT))
      const e = expectFailure(r, "GateRefused")
      expect(e.gate).toBe("round_cap")
    }).pipe(Effect.provide(layer))
  })

  itEffect(
    "reviewer dispatch records reviewer_tree_fingerprint (dirty-reviewer check is worthless without it)",
    () => {
      const fsFake = seedFs(baseState({ step: "plan_review" }), {
        [ROOT + "/" + planFixture.path]: planFixture.text,
      })
      const { layer, fakeFs } = layerOf(fsFake, {
        herdr: { enabled: false },
        vcs: { fingerprint: "M some/file.ts" },
      })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan_review" }, ROOT)
        expect(result.ok).toBe(true)
        expect(savedState(fakeFs).reviewer_tree_fingerprint).toBe(
          "M some/file.ts",
        )
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "an existing artifact is renamed to .bak.<millis> before dispatch (stale artifacts would be read as fresh by wait)",
    () => {
      const artifactPath = `${ROOT}/.apnea/artifacts/plan.md`
      const fsFake = seedFs(baseState({ step: "planning" }), {
        [artifactPath]: "stale content",
      })
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(result.ok).toBe(true)
        expect(fakeFs.files.has(artifactPath)).toBe(false)
        const backups = [...fakeFs.files.keys()].filter((k) =>
          k.startsWith(`${artifactPath}.bak.`),
        )
        expect(backups.length).toBe(1)
        expect(fakeFs.files.get(backups[0]!)).toBe("stale content")
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "interactive path sets role_panes[role] and pending_pane_id from the fake launch",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer, fakeFs, herdr } = layerOf(fsFake, {
        herdr: {
          enabled: true,
          interactive: {
            pane_id: "pane-42",
            label: "apnea:planner:abc",
            reused: false,
            prompt_accepted: true,
            prompt_attempts: 1,
            last_status: "working",
          },
        },
      })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(result.ok).toBe(true)
        if (result.ok) {
          expect(result.data?.launch).toMatchObject({
            pane_id: "pane-42",
            mode: "interactive",
          })
        }
        expect(herdr.interactiveCalls.length).toBe(1)
        const saved = savedState(fakeFs)
        expect(saved.pending_pane_id).toBe("pane-42")
        expect(saved.pending_delivery).toBe("interactive")
        expect(saved.role_panes.planner).toEqual({
          pane_id: "pane-42",
          label: "apnea:planner:abc",
          profile_fingerprint: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        })
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "dispatch passes private flags only to the worker and reuses its pane by digest",
    () => {
      const fs = seedFs(baseState())
      const cfg = {
        ...INTERACTIVE_CFG,
        profiles: {
          pi: { cmd_interactive: ["pi", "--private", "test-secret"] },
        },
      }
      const t = layerOf(fs, { cfg })
      return Effect.gen(function* () {
        const first = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(t.herdr.interactiveCalls[0]?.cmd).toContain("test-secret")
        expect(JSON.stringify(first)).not.toContain("test-secret")
        expect(fs.files.get(statePath(ROOT))).not.toContain("test-secret")
        const panes = savedState(fs).role_panes
        fs.files.set(
          statePath(ROOT),
          JSON.stringify(baseState({ role_panes: panes })),
        )
        yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(t.herdr.interactiveCalls[1]?.prefer?.pane_id).toBe(
          panes.planner?.pane_id,
        )
      }).pipe(Effect.provide(t.layer))
    },
  )
  itEffect(
    "reuses a role pane only while its effective profile and command match",
    () => {
      const matching = {
        pane_id: "pane-old",
        label: "apnea:planner:old",
        profile_fingerprint: '["pi",["pi"]]',
      }
      const matchingFs = seedFs(
        baseState({ step: "planning", role_panes: { planner: matching } }),
      )
      const profileChangedFs = seedFs(
        baseState({ step: "planning", role_panes: { planner: matching } }),
      )
      const commandChangedFs = seedFs(
        baseState({ step: "planning", role_panes: { planner: matching } }),
      )
      const same = layerOf(matchingFs)
      const profileChanged = layerOf(profileChangedFs, {
        cfg: {
          profiles: { alternate: { cmd_interactive: ["pi"] } },
          roles: {
            planner: { profile: "alternate" },
            reviewer: { profile: "alternate" },
            coder: { profile: "alternate" },
          },
          review_round_cap: 3,
          timeouts_ms: {},
        },
      })
      const commandChanged = layerOf(commandChangedFs, {
        cfg: {
          profiles: { pi: { cmd_interactive: ["pi", "--new"] } },
          roles: {
            planner: { profile: "pi" },
            reviewer: { profile: "pi" },
            coder: { profile: "pi" },
          },
          review_round_cap: 3,
          timeouts_ms: {},
        },
      })
      return Effect.gen(function* () {
        yield* dispatchWorkflow({ kind: "plan" }, ROOT).pipe(
          Effect.provide(same.layer),
        )
        yield* dispatchWorkflow({ kind: "plan" }, ROOT).pipe(
          Effect.provide(profileChanged.layer),
        )
        yield* dispatchWorkflow({ kind: "plan" }, ROOT).pipe(
          Effect.provide(commandChanged.layer),
        )
        expect(same.herdr.interactiveCalls[0]?.prefer).toEqual(matching)
        expect(profileChanged.herdr.interactiveCalls[0]?.prefer).toBeNull()
        expect(commandChanged.herdr.interactiveCalls[0]?.prefer).toBeNull()
        // Replacement must not erase the old worker from abandon ownership.
        expect(savedState(profileChanged.fakeFs).acquired_panes).toEqual([
          { pane_id: "pane-old", label: "apnea:planner:old" },
          { pane_id: "pane-1", label: "apnea:planner:fake" },
        ])
        expect(
          savedState(profileChanged.fakeFs).role_panes.planner
            ?.profile_fingerprint,
        ).not.toEqual(
          savedState(matchingFs).role_panes.planner?.profile_fingerprint,
        )
        expect(
          savedState(commandChanged.fakeFs).role_panes.planner
            ?.profile_fingerprint,
        ).not.toEqual(
          savedState(matchingFs).role_panes.planner?.profile_fingerprint,
        )
      })
    },
  )

  itEffect(
    "a stale current Herdr pane falls back to one manual-launch task",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer, fakeFs, herdr } = layerOf(fsFake, {
        herdr: { enabled: true, availability: "unavailable" },
      })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(result.ok).toBe(true)
        if (result.ok) expect(result.message).toContain("no Herdr")
        expect(herdr.interactiveCalls).toHaveLength(0)
        expect(
          [...fakeFs.files.keys()].filter((file) =>
            file.includes("/.apnea/tasks/"),
          ),
        ).toHaveLength(1)
        expect(savedState(fakeFs).pending_pane_id).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect("a genuine Herdr preflight failure writes no task", () => {
    const fsFake = seedFs(baseState({ step: "planning" }))
    const { layer, fakeFs } = layerOf(fsFake, {
      herdr: {
        availability: new HerdrError({ message: "herdr daemon unavailable" }),
      },
    })
    return Effect.gen(function* () {
      const result = yield* Effect.result(
        dispatchWorkflow({ kind: "plan" }, ROOT),
      )
      expect(expectFailure(result, "HerdrError").message).toBe(
        "herdr daemon unavailable",
      )
      expect(
        [...fakeFs.files.keys()].some((file) =>
          file.includes("/.apnea/tasks/"),
        ),
      ).toBe(false)
    }).pipe(Effect.provide(layer))
  })

  itEffect(
    "package rework advances the review round and preserves the prior package",
    () => {
      const oldPackage = `${ROOT}/.apnea/artifacts/phase-01/round-1/phase-package.md`
      const fsFake = seedFs(
        baseState({
          step: "phase_packaging",
          rounds: { "phase-01/code_review": 1 },
          current_phase_package:
            ".apnea/artifacts/phase-01/round-1/phase-package.md",
          current_code_review:
            ".apnea/artifacts/phase-01/round-1/code-review.md",
          required_rework: "phase_package",
        }),
        { [oldPackage]: "old package" },
      )
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "phase_package" }, ROOT)
        expect(result.ok).toBe(true)
        expect(result.data?.round).toBe(2)
        expect(result.data?.artifact).toBe(
          ".apnea/artifacts/phase-01/round-2/phase-package.md",
        )
        expect(fakeFs.files.get(oldPackage)).toBe("old package")
        const saved = savedState(fakeFs)
        expect(saved.rounds["phase-01/code_review"]).toBe(2)
        expect(saved.required_rework).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "package rework at the round cap refuses without changing any workflow artifact or state",
    () => {
      const oldPackage = `${ROOT}/.apnea/artifacts/phase-01/round-3/phase-package.md`
      const state = baseState({
        step: "phase_packaging",
        rounds: { "phase-01/code_review": 3 },
        current_phase_package:
          ".apnea/artifacts/phase-01/round-3/phase-package.md",
        current_code_review: ".apnea/artifacts/phase-01/round-3/code-review.md",
        required_rework: "phase_package",
      })
      const fsFake = seedFs(state, { [oldPackage]: "prior package" })
      const before = new Map(fsFake.files)
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "phase_package" }, ROOT),
        )
        const error = expectFailure(result, "GateRefused")
        expect(error.gate).toBe("round_cap")
        expect(fakeFs.files).toEqual(before)
        const saved = savedState(fakeFs)
        expect(saved.rounds["phase-01/code_review"]).toBe(3)
        expect(saved.required_rework).toBe("phase_package")
        expect(saved.current_phase_package).toBe(
          ".apnea/artifacts/phase-01/round-3/phase-package.md",
        )
        expect(taskFiles(fakeFs)).toEqual([])
      }).pipe(Effect.provide(layer))
    },
  )

  for (const cap of [1, 3]) {
    itEffect(
      `reset at cap ${cap} keeps the latest plan rejection and grants a new review number`,
      () => {
        const file = `.apnea/artifacts/plan-review/round-${cap}.md`
        const fake = seedFs(
          baseState({
            step: "planning",
            rounds: { plan_review: cap },
            required_rework: "plan",
          }),
          { [`${ROOT}/${file}`]: "latest rejection" },
        )
        const { layer } = layerOf(fake, {
          cfg: { ...INTERACTIVE_CFG, review_round_cap: cap },
          herdr: { enabled: false },
        })
        return Effect.gen(function* () {
          const blocked = yield* Effect.result(
            dispatchWorkflow({ kind: "plan" }, ROOT),
          )
          expect(expectFailure(blocked, "GateRefused").gate).toBe("round_cap")
          yield* resetRoundsWorkflow({ gate: "plan_review" }, ROOT)
          const plan = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
          expect(plan.data?.round).toBe(cap + 1)
          expect(fake.files.get(`${ROOT}/${plan.data?.task}`)).toContain(file)
          fake.files.set(
            `${ROOT}/${plan.data?.artifact}`,
            "---\nstatus: done\n---\nRevised",
          )
          yield* waitWorkflow({}, ROOT)
          const review = yield* dispatchWorkflow({ kind: "plan_review" }, ROOT)
          expect(review.data?.artifact).toBe(
            `.apnea/artifacts/plan-review/round-${cap + 1}.md`,
          )
          expect(fake.files.get(`${ROOT}/${file}`)).toBe("latest rejection")
        }).pipe(Effect.provide(layer))
      },
    )
  }

  itEffect("plan rework advances without the deprecated assertion", () => {
    const fsFake = seedFs(
      baseState({
        step: "planning",
        rounds: { plan_review: 1 },
        required_rework: "plan",
      }),
    )
    const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
      expect(result.data?.round).toBe(2)
      expect(savedState(fakeFs).required_rework).toBeNull()
    }).pipe(Effect.provide(layer))
  })

  itEffect(
    "legacy ambiguous planning accepts one explicit rework assertion",
    () => {
      const { required_rework: _requiredRework, ...legacy } = baseState({
        step: "planning",
        rounds: { plan_review: 1 },
      })
      const fsFake = makeFakeFileSystem({
        [statePath(ROOT)]: `${JSON.stringify(legacy, null, 2)}\n`,
        ...briefFiles("/pkg"),
      })
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow(
          { kind: "plan", rework: true },
          ROOT,
        )
        expect(result.data?.round).toBe(2)
        expect(savedState(fakeFs).required_rework).toBeNull()
        expect(savedState(fakeFs).rounds.plan_review).toBe(2)
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "completed legacy package rework followed by ordinary coding does not advance again",
    () => {
      const { required_rework: _requiredRework, ...legacy } = baseState({
        step: "coding",
        rounds: { "phase-01/code_review": 2 },
        current_phase_package:
          ".apnea/artifacts/phase-01/round-2/phase-package.md",
        current_code_review: ".apnea/artifacts/phase-01/round-1/code-review.md",
      })
      const fsFake = makeFakeFileSystem({
        [statePath(ROOT)]: `${JSON.stringify(legacy, null, 2)}\n`,
        ...briefFiles("/pkg"),
      })
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "code" }, ROOT)
        expect(result.data?.round).toBe(2)
        expect(savedState(fakeFs).rounds["phase-01/code_review"]).toBe(2)
        expect(savedState(fakeFs).required_rework).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect("explicit legacy code assertion advances exactly once", () => {
    const { required_rework: _requiredRework, ...legacy } = baseState({
      step: "coding",
      rounds: { "phase-01/code_review": 1 },
      current_code_review: ".apnea/artifacts/phase-01/round-1/code-review.md",
    })
    const fsFake = makeFakeFileSystem({
      [statePath(ROOT)]: `${JSON.stringify(legacy, null, 2)}\n`,
      ...briefFiles("/pkg"),
    })
    const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      const result = yield* dispatchWorkflow(
        { kind: "code", rework: true },
        ROOT,
      )
      expect(result.data?.round).toBe(2)
      expect(savedState(fakeFs).rounds["phase-01/code_review"]).toBe(2)
      expect(savedState(fakeFs).required_rework).toBeNull()
    }).pipe(Effect.provide(layer))
  })

  itEffect(
    "explicit redelivery reuses prepared ownership and the same round exactly once",
    () => {
      const fsFake = seedFs(
        baseState({
          step: "coding",
          rounds: { "phase-01/code_review": 1 },
          required_rework: "code",
        }),
      )
      const first = layerOf(fsFake)
      return Effect.gen(function* () {
        const initial = yield* dispatchWorkflow({ kind: "code" }, ROOT)
        expect(initial.data?.round).toBe(2)
        expect(savedState(fsFake).required_rework).toBeNull()
        expect(savedState(fsFake).rounds["phase-01/code_review"]).toBe(2)

        const ordinary = yield* Effect.result(
          dispatchWorkflow({ kind: "code" }, ROOT),
        )
        expect(expectFailure(ordinary, "GateRefused").gate).toBe(
          "dispatch_pending",
        )

        const artifact = `${ROOT}/${savedState(fsFake).pending_artifact}`
        fsFake.files.set(artifact, "incomplete prior output")
        const redelivery = layerOf(fsFake, {
          cfg: { ...INTERACTIVE_CFG, review_round_cap: 1 },
          herdr: {
            availability: "available",
            pane: () => ({ ok: false, missing: true }),
          },
        })
        const result = yield* dispatchWorkflow(
          { kind: "code", redeliver: true },
          ROOT,
        ).pipe(Effect.provide(redelivery.layer))
        expect(result.data?.round).toBe(2)
        expect(result.data?.artifact).toBe(
          ".apnea/artifacts/phase-01/round-2/coder-result.md",
        )
        expect(savedState(fsFake).required_rework).toBeNull()
        expect(savedState(fsFake).rounds["phase-01/code_review"]).toBe(2)
        expect(taskFiles(fsFake)).toHaveLength(2)
        expect(
          [...fsFake.files.entries()].some(
            ([path, body]) =>
              path.startsWith(`${artifact}.bak.`) &&
              body === "incomplete prior output",
          ),
        ).toBe(true)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "manual dispatch requires explicit redelivery and keeps its round",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const first = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(savedState(fsFake).pending_delivery).toBe("manual")
        const result = yield* dispatchWorkflow(
          { kind: "plan", redeliver: true },
          ROOT,
        )
        expect(result.data?.round).toBe(1)
        expect(taskFiles(fsFake)).toHaveLength(2)
        expect(savedState(fsFake).pending_pane_id).toBeNull()
        expect(savedState(fsFake).pending_delivery).toBe("manual")
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "interactive prepared ownership refuses redelivery when launch acceptance cannot be persisted",
    () => {
      let stateWrites = 0
      const fsFake = makeFakeFileSystem(
        {
          [statePath(ROOT)]: `${JSON.stringify(
            baseState({ step: "planning" }),
            null,
            2,
          )}\n`,
          ...briefFiles("/pkg"),
        },
        {
          failWrite: (path) => {
            if (path !== statePath(ROOT)) return null
            stateWrites += 1
            return stateWrites === 3
              ? new Error("final interactive state save failed")
              : null
          },
        },
      )
      const first = layerOf(fsFake)
      return Effect.gen(function* () {
        const initial = yield* Effect.exit(
          dispatchWorkflow({ kind: "plan" }, ROOT),
        )
        expect(Exit.isFailure(initial)).toBe(true)
        expect(stateWrites).toBe(3)
        expect(first.herdr.interactiveCalls).toHaveLength(1)
        expect(savedState(fsFake).pending_artifact).toBe(
          ".apnea/artifacts/plan.md",
        )
        expect(savedState(fsFake).pending_delivery).toBe("interactive")
        expect(savedState(fsFake).pending_pane_id).toBe("pane-1")

        const retry = layerOf(fsFake, {
          herdr: {
            availability: "available",
            pane: () => ({ ok: false }),
          },
        })
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT).pipe(
            Effect.provide(retry.layer),
          ),
        )
        const failure = expectFailure(result, "GateRefused")
        expect(failure.gate).toBe("redelivery")
        expect(failure.details?.liveness).toBe("ambiguous")
        expect(retry.herdr.interactiveCalls).toHaveLength(0)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect("legacy null-pane ownership refuses ambiguous redelivery", () => {
    const { pending_delivery: _pendingDelivery, ...legacy } = baseState({
      step: "planning",
      pending_artifact: ".apnea/artifacts/plan.md",
      pending_role: "planner",
    })
    const fsFake = makeFakeFileSystem({
      [statePath(ROOT)]: `${JSON.stringify(legacy, null, 2)}\n`,
      ...briefFiles("/pkg"),
    })
    const { layer, herdr } = layerOf(fsFake)
    return Effect.gen(function* () {
      const result = yield* Effect.result(
        dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT),
      )
      const failure = expectFailure(result, "GateRefused")
      expect(failure.gate).toBe("redelivery")
      expect(failure.message).toContain("ambiguous")
      expect(herdr.interactiveCalls).toHaveLength(0)
    }).pipe(Effect.provide(layer))
  })

  itEffect(
    "complete dead-pane artifact refuses redelivery without mutation or launch",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const first = layerOf(fsFake)
      return Effect.gen(function* () {
        yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        const artifact = `${ROOT}/${savedState(fsFake).pending_artifact}`
        const complete = "---\nstatus: done\n---\nFinished plan.\n"
        fsFake.files.set(artifact, complete)
        const tasksBefore = taskFiles(fsFake)
        let paneChecks = 0

        const retry = layerOf(fsFake, {
          herdr: {
            availability: "available",
            pane: () => {
              paneChecks += 1
              return { ok: false, missing: true }
            },
          },
        })
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT).pipe(
            Effect.provide(retry.layer),
          ),
        )
        const failure = expectFailure(result, "GateRefused")
        expect(failure.gate).toBe("redelivery")
        expect(failure.message).toContain("workflow_wait")
        expect(failure.details).toMatchObject({
          artifact: ".apnea/artifacts/plan.md",
          kind: "plan",
          next: "workflow_wait",
        })
        expect(fsFake.files.get(artifact)).toBe(complete)
        expect(taskFiles(fsFake)).toEqual(tasksBefore)
        expect(paneChecks).toBe(0)
        expect(retry.herdr.interactiveCalls).toHaveLength(0)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "review status done without verdict remains incomplete and reaches liveness validation",
    () => {
      const fsFake = seedFs(baseState({ step: "code_review" }), {
        [ROOT + "/.apnea/artifacts/phase-01/round-1/phase-package.md"]:
          "Original package",
      })
      const first = layerOf(fsFake)
      return Effect.gen(function* () {
        yield* dispatchWorkflow({ kind: "code_review" }, ROOT)
        const artifact = `${ROOT}/${savedState(fsFake).pending_artifact}`
        const incomplete = "---\nstatus: done\n---\nMissing verdict.\n"
        fsFake.files.set(artifact, incomplete)
        let paneChecks = 0

        const retry = layerOf(fsFake, {
          herdr: {
            availability: "available",
            pane: () => {
              paneChecks += 1
              return { ok: true, agent_status: "working" }
            },
          },
        })
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "code_review", redeliver: true }, ROOT).pipe(
            Effect.provide(retry.layer),
          ),
        )
        const failure = expectFailure(result, "GateRefused")
        expect(failure.gate).toBe("redelivery")
        expect(failure.message).toContain("prior pane is working")
        expect(fsFake.files.get(artifact)).toBe(incomplete)
        expect(paneChecks).toBe(1)
        expect(retry.herdr.interactiveCalls).toHaveLength(0)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "redelivering a legacy review without recorded inputs isolates a delayed verdict",
    () => {
      const pending = ".apnea/artifacts/phase-01/round-1/code-review.md"
      const pkg = ".apnea/artifacts/phase-01/round-1/phase-package.md"
      const f = seedFs(
        baseState({
          step: "code_review",
          pending_role: "reviewer",
          pending_delivery: "manual",
          pending_artifact: pending,
          current_phase_package: pkg,
        }),
        { [ROOT + "/" + pkg]: "old package" },
      )
      const { layer } = layerOf(f, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const next = yield* dispatchWorkflow(
          { kind: "code_review", redeliver: true },
          ROOT,
        )
        expect(next.data?.artifact).not.toBe(pending)
        expect(savedState(f).pending_artifact).toBe(
          next.data?.artifact as string,
        )
      }).pipe(Effect.provide(layer))
    },
  )
  itEffect("complete manual artifact refuses explicit redelivery", () => {
    const fsFake = seedFs(baseState({ step: "planning" }))
    const manual = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      yield* dispatchWorkflow({ kind: "plan" }, ROOT)
      const artifact = `${ROOT}/${savedState(fsFake).pending_artifact}`
      const complete = "---\nstatus: done\n---\nFinished manually.\n"
      fsFake.files.set(artifact, complete)

      const result = yield* Effect.result(
        dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT),
      )
      const failure = expectFailure(result, "GateRefused")
      expect(failure.gate).toBe("redelivery")
      expect(failure.details?.next).toBe("workflow_wait")
      expect(fsFake.files.get(artifact)).toBe(complete)
      expect(taskFiles(fsFake)).toHaveLength(1)
      expect(manual.herdr.interactiveCalls).toHaveLength(0)
    }).pipe(Effect.provide(manual.layer))
  })

  itEffect(
    "redelivery completion guard matches wait advance eligibility for review frontmatter",
    () => {
      const cases = [
        {
          name: "approved plan review",
          kind: "plan_review" as const,
          step: "plan_review" as const,
          frontmatter: "status: done\nverdict: APPROVED",
          advances: true,
        },
        {
          name: "changes-required plan review",
          kind: "plan_review" as const,
          step: "plan_review" as const,
          frontmatter: "status: done\nverdict: CHANGES_REQUIRED",
          advances: true,
        },
        {
          name: "plan review carrying rework",
          kind: "plan_review" as const,
          step: "plan_review" as const,
          frontmatter: "status: done\nverdict: CHANGES_REQUIRED\nrework: code",
          advances: false,
        },
        {
          name: "approved code review",
          kind: "code_review" as const,
          step: "code_review" as const,
          frontmatter: "status: done\nverdict: APPROVED",
          advances: true,
        },
        {
          name: "approved code review carrying rework",
          kind: "code_review" as const,
          step: "code_review" as const,
          frontmatter: "status: done\nverdict: APPROVED\nrework: code",
          advances: false,
        },
        {
          name: "changes-required code review without target",
          kind: "code_review" as const,
          step: "code_review" as const,
          frontmatter: "status: done\nverdict: CHANGES_REQUIRED",
          advances: true,
        },
        {
          name: "changes-required code review targeting code",
          kind: "code_review" as const,
          step: "code_review" as const,
          frontmatter: "status: done\nverdict: CHANGES_REQUIRED\nrework: code",
          advances: true,
        },
        {
          name: "changes-required code review targeting phase package",
          kind: "code_review" as const,
          step: "code_review" as const,
          frontmatter:
            "status: done\nverdict: CHANGES_REQUIRED\nrework: phase_package",
          advances: true,
        },
        {
          name: "changes-required code review with unknown target",
          kind: "code_review" as const,
          step: "code_review" as const,
          frontmatter:
            "status: done\nverdict: CHANGES_REQUIRED\nrework: planner",
          advances: false,
        },
      ]

      return Effect.gen(function* () {
        for (const testCase of cases) {
          const artifact =
            testCase.kind === "plan_review"
              ? ".apnea/artifacts/plan-review/round-1.md"
              : ".apnea/artifacts/phase-01/round-1/code-review.md"
          const state = baseState({
            step: testCase.step,
            ...(testCase.kind === "plan_review"
              ? { plan_review_input: reviewedPlan }
              : {}),
            rounds:
              testCase.kind === "plan_review"
                ? { plan_review: 1 }
                : { "phase-01/code_review": 1 },
            pending_artifact: artifact,
            pending_role: "reviewer",
            pending_delivery: "interactive",
            pending_pane_id: "pane-reviewer",
            pending_pane_label: "apnea:reviewer:existing",
          })
          const files = {
            [ROOT + "/" + planFixture.path]: planFixture.text,
            [`${ROOT}/${artifact}`]: `---\n${testCase.frontmatter}\n---\nReview body.\n`,
          }
          const redeliveryFs = seedFs(state, files)
          const waitFs = seedFs(state, files)
          const redelivery = layerOf(redeliveryFs, {
            herdr: {
              availability: "available",
              pane: () => ({ ok: true, agent_status: "working" }),
            },
          })
          const waiting = layerOf(waitFs)

          const guardResult = yield* Effect.result(
            dispatchWorkflow(
              { kind: testCase.kind, redeliver: true },
              ROOT,
            ).pipe(Effect.provide(redelivery.layer)),
          )
          const waitResult = yield* Effect.result(
            waitWorkflow({}, ROOT).pipe(Effect.provide(waiting.layer)),
          )
          const guardRoutesToWait =
            Result.isFailure(guardResult) &&
            guardResult.failure._tag === "GateRefused" &&
            guardResult.failure.details?.next === "workflow_wait"

          expect(guardRoutesToWait, testCase.name).toBe(testCase.advances)
          expect(Result.isSuccess(waitResult), testCase.name).toBe(
            testCase.advances,
          )
        }
      })
    },
  )

  itEffect(
    "redelivery refuses a mismatched kind and current phase path",
    () => {
      const state = baseState({
        step: "coding",
        rounds: { "phase-01/code_review": 2 },
        pending_artifact: ".apnea/artifacts/phase-02/round-2/coder-result.md",
        pending_role: "coder",
      })
      const fsFake = seedFs(state)
      const { layer, fakeFs } = layerOf(fsFake, {
        herdr: { availability: "available" },
      })
      return Effect.gen(function* () {
        const wrongKind = yield* Effect.result(
          dispatchWorkflow({ kind: "phase_package", redeliver: true }, ROOT),
        )
        expect(expectFailure(wrongKind, "GateRefused").gate).toBe("redelivery")

        const wrongPhase = yield* Effect.result(
          dispatchWorkflow({ kind: "code", redeliver: true }, ROOT),
        )
        expect(expectFailure(wrongPhase, "GateRefused").gate).toBe("redelivery")
        expect(savedState(fakeFs)).toEqual(state)
        expect(taskFiles(fakeFs)).toEqual([])
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect("redelivery refuses live and ambiguous panes", () => {
    const fsFake = seedFs(baseState({ step: "planning" }))
    const first = layerOf(fsFake)
    return Effect.gen(function* () {
      yield* dispatchWorkflow({ kind: "plan" }, ROOT)

      const live = layerOf(fsFake, {
        herdr: {
          availability: "available",
          pane: () => ({ ok: true, agent_status: "working" }),
        },
      })
      const liveResult = yield* Effect.result(
        dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT).pipe(
          Effect.provide(live.layer),
        ),
      )
      expect(expectFailure(liveResult, "GateRefused").gate).toBe("redelivery")

      const uncertainLookup = layerOf(fsFake, {
        herdr: {
          availability: "available",
          pane: () => ({ ok: false }),
        },
      })
      const uncertainLookupResult = yield* Effect.result(
        dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT).pipe(
          Effect.provide(uncertainLookup.layer),
        ),
      )
      expect(expectFailure(uncertainLookupResult, "GateRefused").gate).toBe(
        "redelivery",
      )

      const ambiguous = layerOf(fsFake, {
        herdr: { availability: "unavailable" },
      })
      const ambiguousResult = yield* Effect.result(
        dispatchWorkflow({ kind: "plan", redeliver: true }, ROOT).pipe(
          Effect.provide(ambiguous.layer),
        ),
      )
      expect(expectFailure(ambiguousResult, "GateRefused").gate).toBe(
        "redelivery",
      )
      expect(taskFiles(fsFake)).toHaveLength(1)
    }).pipe(Effect.provide(first.layer))
  })

  itEffect(
    "interactive dispatch's legal_next omits dispatch_role — a dispatch is already outstanding",
    () => {
      // Same reasoning as the no-herdr branch's legal_next test above: this
      // is the OTHER `ok(...)` return site in dispatch.ts, and both must
      // agree that `workflow_wait` is the only legal next call.
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer } = layerOf(fsFake, {
        herdr: {
          enabled: true,
          interactive: {
            pane_id: "pane-42",
            label: "apnea:planner:abc",
            reused: false,
            prompt_accepted: true,
            prompt_attempts: 1,
            last_status: "working",
          },
        },
      })
      return Effect.gen(function* () {
        const result = yield* dispatchWorkflow({ kind: "plan" }, ROOT)
        expect(result.ok).toBe(true)
        expect(result.legal_next).toEqual(["workflow_wait"])
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "redelivery persistence failure restores prior ownership and artifact before launch",
    () => {
      let failStateSave = false
      const fsFake = makeFakeFileSystem(
        {
          [statePath(ROOT)]: `${JSON.stringify(
            baseState({ step: "coding" }),
            null,
            2,
          )}\n`,
          ...briefFiles("/pkg"),
        },
        {
          failWrite: (path) =>
            failStateSave && path === statePath(ROOT)
              ? new Error("redelivery state disk full")
              : null,
        },
      )
      const first = layerOf(fsFake)
      return Effect.gen(function* () {
        yield* dispatchWorkflow({ kind: "code" }, ROOT)
        const artifact = `${ROOT}/${savedState(fsFake).pending_artifact}`
        fsFake.files.set(artifact, "incomplete prior output")
        const before = new Map(fsFake.files)
        failStateSave = true

        const redelivery = layerOf(fsFake, {
          herdr: {
            availability: "available",
            pane: () => ({ ok: false, missing: true }),
          },
        })
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "code", redeliver: true }, ROOT).pipe(
            Effect.provide(redelivery.layer),
          ),
        )
        expect(expectFailure(result, "HerdrError").message).toContain(
          "redelivery state disk full",
        )
        expect(redelivery.herdr.interactiveCalls).toHaveLength(0)
        expect(fsFake.files).toEqual(before)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "redelivery launch rollback restores prior ownership and artifact",
    () => {
      const fsFake = seedFs(baseState({ step: "coding" }))
      const first = layerOf(fsFake)
      return Effect.gen(function* () {
        yield* dispatchWorkflow({ kind: "code" }, ROOT)
        const artifact = `${ROOT}/${savedState(fsFake).pending_artifact}`
        fsFake.files.set(artifact, "incomplete prior output")
        const before = new Map(fsFake.files)

        const redelivery = layerOf(fsFake, {
          herdr: {
            availability: "available",
            pane: () => ({ ok: false, missing: true }),
            interactive: new HerdrError({
              message: "redelivery pane split failed",
              details: { delivery: "not_delivered" },
            }),
          },
        })
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "code", redeliver: true }, ROOT).pipe(
            Effect.provide(redelivery.layer),
          ),
        )
        expect(expectFailure(result, "HerdrError").message).toBe(
          "redelivery pane split failed",
        )
        expect(fsFake.files).toEqual(before)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "legacy floating project config cannot change any role from reusable interactive dispatch",
    () => {
      const global = decodeGlobalConfig({
        profiles: {
          pi: {
            cmd_interactive: ["pi", "--interactive"],
            cmd_oneshot: ["pi", "-p"],
          },
        },
        roles: INTERACTIVE_CFG.roles,
      })
      const project = decodeProjectConfig({ pane_style: "floating" })
      if (global._tag === "Failure" || project._tag === "Failure") {
        throw new Error("legacy config fixture must decode")
      }
      const cfg = applyProjectConfig(global.success, project.success)
      const cases = [
        {
          step: "planning" as const,
          kind: "plan" as const,
          role: "planner" as const,
        },
        {
          step: "plan_review" as const,
          kind: "plan_review" as const,
          role: "reviewer" as const,
        },
        {
          step: "coding" as const,
          kind: "code" as const,
          role: "coder" as const,
        },
      ]

      return Effect.gen(function* () {
        for (const testCase of cases) {
          const remembered = {
            pane_id: `pane-${testCase.role}`,
            label: `apnea:${testCase.role}:existing`,
            profile_fingerprint: '["pi",["pi","--interactive"]]',
          }
          const fsFake = seedFs(
            baseState({
              step: testCase.step,
              role_panes: { [testCase.role]: remembered },
            }),
            { [ROOT + "/" + planFixture.path]: planFixture.text },
          )
          const testLayer = layerOf(fsFake, {
            cfg,
            herdr: {
              interactive: {
                pane_id: remembered.pane_id,
                label: remembered.label,
                reused: true,
                prompt_accepted: true,
                prompt_attempts: 1,
                last_status: "working",
              },
            },
          })
          const result = yield* dispatchWorkflow(
            { kind: testCase.kind },
            ROOT,
          ).pipe(Effect.provide(testLayer.layer))
          expect(testLayer.herdr.interactiveCalls).toHaveLength(1)
          expect(testLayer.herdr.interactiveCalls[0]).toMatchObject({
            role: testCase.role,
            cmd: ["pi", "--interactive"],
            prefer: remembered,
          })
          expect(result.data?.launch).toMatchObject({
            mode: "interactive",
            reused: true,
          })
          const launch = result.data?.launch as Record<string, unknown>
          expect("pane_style" in launch).toBe(false)
        }
      })
    },
  )

  itEffect(
    "oneshot-only profile refuses before writing a task even without Herdr",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer, fakeFs } = layerOf(fsFake, {
        herdr: { enabled: false },
        cfg: NO_INTERACTIVE_CFG,
      })
      return Effect.gen(function* () {
        const r = yield* Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT))
        const e = expectFailure(r, "ConfigError")
        expect(e.message).toContain("cmd_interactive")
        expect(taskFiles(fakeFs)).toEqual([])

        const out = toToolResult(e)
        expect(out.ok).toBe(false)
        expect(out.data?.task).toBeUndefined()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "late interactive launch failure restores the exact pre-dispatch files",
    () => {
      const artifact = `${ROOT}/.apnea/artifacts/plan.md`
      const fsFake = seedFs(
        baseState({
          step: "planning",
          rounds: { plan_review: 1 },
          required_rework: "plan",
        }),
        {
          [artifact]: "prior plan",
        },
      )
      const before = new Map(fsFake.files)
      const { layer, fakeFs } = layerOf(fsFake, {
        herdr: {
          enabled: true,
          interactive: new HerdrError({ message: "pane split failed" }),
        },
      })
      return Effect.gen(function* () {
        const r = yield* Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT))
        const e = expectFailure(r, "HerdrError")
        expect(e.message).toBe("pane split failed")
        expect(e.details).toMatchObject({
          artifact: ".apnea/artifacts/plan.md",
          rolled_back: true,
        })
        expect(fakeFs.files).toEqual(before)
        expect(savedState(fakeFs).required_rework).toBe("plan")
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "ambiguous pane-run failure preserves task, pending state, and retry ownership",
    () => {
      const error = new HerdrError({
        message: "herdr pane run failed: response lost",
        command: "herdr pane run",
        details: {
          delivery: "unknown",
          pane_id: "pane-42",
          pane_label: "apnea:planner:abc",
          reused: false,
        },
      })
      const fsFake = seedFs(baseState({ step: "planning" }))
      const first = layerOf(fsFake, { herdr: { interactive: error } })
      return Effect.gen(function* () {
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT),
        )
        const failure = expectFailure(result, "HerdrError")
        expect(failure.message).toContain("response lost")
        expect(failure.details).toMatchObject({
          delivery: "unknown",
          pending_preserved: true,
        })
        const saved = savedState(fsFake)
        expect(saved.pending_artifact).toBe(".apnea/artifacts/plan.md")
        expect(saved.pending_pane_id).toBe("pane-42")
        expect(taskFiles(fsFake)).toHaveLength(1)

        const retry = layerOf(fsFake)
        const retried = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT).pipe(
            Effect.provide(retry.layer),
          ),
        )
        const retryFailure = expectFailure(retried, "GateRefused")
        expect(retryFailure.gate).toBe("dispatch_pending")
        expect(retry.herdr.interactiveCalls).toHaveLength(0)
        expect(taskFiles(fsFake)).toHaveLength(1)
      }).pipe(Effect.provide(first.layer))
    },
  )

  itEffect(
    "unknown delivery before a pane id preserves null-pane pending ownership",
    () => {
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer } = layerOf(fsFake, {
        herdr: {
          interactive: new HerdrError({
            message: "herdr pane split timed out",
            details: { delivery: "unknown" },
          }),
        },
      })
      return Effect.gen(function* () {
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT),
        )
        const failure = expectFailure(result, "HerdrError")
        expect(failure.details).toMatchObject({
          delivery: "unknown",
          // No pane id reached the state machine, so nothing preserved
          // pending ownership — claiming otherwise would invite a redelivery
          // against ownership that was never written.
          pending_preserved: false,
        })
        const saved = savedState(fsFake)
        expect(saved.pending_artifact).toBe(".apnea/artifacts/plan.md")
        expect(saved.pending_pane_id).toBeNull()
        expect(taskFiles(fsFake)).toHaveLength(1)
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "definite launch failure reports rollback cleanup failure without hiding launch error",
    () => {
      const fsFake = makeFakeFileSystem(
        {
          [statePath(ROOT)]: `${JSON.stringify(baseState(), null, 2)}\n`,
          ...briefFiles("/pkg"),
        },
        {
          failRemove: (path) =>
            path.includes("/.apnea/tasks/") && path.endsWith(".md")
              ? new Error("cleanup disk failure")
              : null,
        },
      )
      const { layer } = layerOf(fsFake, {
        herdr: {
          interactive: new HerdrError({
            message: "pane split failed",
            details: { delivery: "not_delivered" },
          }),
        },
      })
      return Effect.gen(function* () {
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT),
        )
        const failure = expectFailure(result, "HerdrError")
        expect(failure.message).toBe("pane split failed")
        expect(failure.details?.rolled_back).toBe(false)
        expect(failure.details?.rollback_errors).toEqual([
          expect.stringContaining("cleanup disk failure"),
        ])
        expect(savedState(fsFake).pending_artifact).toBeNull()
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "pending-state persistence failure restores files and never launches a worker",
    () => {
      const artifact = `${ROOT}/.apnea/artifacts/plan.md`
      const state = baseState({
        rounds: { plan_review: 1 },
        required_rework: "plan",
      })
      const fsFake = makeFakeFileSystem(
        {
          [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
          [artifact]: "prior plan",
          ...briefFiles("/pkg"),
        },
        {
          failWrite: (path) =>
            path === statePath(ROOT) ? new Error("state disk full") : null,
        },
      )
      const { layer, herdr } = layerOf(fsFake)
      return Effect.gen(function* () {
        const result = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT),
        )
        const failure = expectFailure(result, "HerdrError")
        expect(failure.message).toContain("state disk full")
        expect(failure.details?.rolled_back).toBe(true)
        expect(herdr.interactiveCalls).toHaveLength(0)
        expect(fsFake.files.get(artifact)).toBe("prior plan")
        expect(taskFiles(fsFake)).toEqual([])
        expect(savedState(fsFake)).toEqual(state)
        expect(savedState(fsFake).required_rework).toBe("plan")
      }).pipe(Effect.provide(layer))
    },
  )

  itEffect(
    "pre-write refusal carries no task/artifact and writes no task file",
    () => {
      // kind=code at step=planning fails before the task file is written.
      const fsFake = seedFs(baseState({ step: "planning" }))
      const { layer, fakeFs } = layerOf(fsFake)
      return Effect.gen(function* () {
        const r = yield* Effect.result(dispatchWorkflow({ kind: "code" }, ROOT))
        const e = expectFailure(r, "IllegalKind")
        const out = toToolResult(e)
        expect(out.data?.task).toBeUndefined()
        expect(out.data?.artifact).toBeUndefined()
        expect(
          [...fakeFs.files.keys()].some((k) => k.includes("/.apnea/tasks/")),
        ).toBe(false)
      }).pipe(Effect.provide(layer))
    },
  )

  test("dispatch stamps the clock so a later wait can resume the budget", async () => {
    // Without a persisted start and deadline, every fresh `apnea wait`
    // process would restart the timeout and a hung role would never fail.
    const now = 1_700_000_000_000
    const state = await runDispatch({ kind: "plan" }, { nowMs: now })
    expect(state.pending_started_at).toBe(now)
    expect(state.pending_deadline_ms).toBe(now + 1_500_000)
    expect(state.pending_nudged_at).toBeNull()
    expect(state.pending_extended).toBe(false)
  })

  itEffect(
    "dispatch clears every recovery-ladder flag the previous role left behind",
    () => {
      // The ladder's flags are one-shot per dispatch. A flag that survives
      // into the next role silently disables that role's recovery: a stale
      // `pending_final_grace` skips its final nudge and 180s grace, a stale
      // `pending_nudged_at` skips its idle nudge, a stale `pending_extended`
      // denies its one-time extension. Nothing else in the suite covers
      // this — deleting a line from `resetRecoveryLadder` left the whole
      // suite green.
      //
      // BOTH save paths, because `dispatch` resets the ladder twice: once
      // on the manual-launch branch (no herdr) and once on the herdr
      // branch. The first version of this test ran only `enabled: false`,
      // so deleting the reset from the herdr path — the one every real run
      // takes — still passed.
      const seed = () =>
        seedFs(
          baseState({
            step: "planning",
            pending_nudged_at: 1_234,
            pending_final_grace: true,
            pending_extended: true,
          }),
        )
      const manual = layerOf(seed(), { herdr: { enabled: false } })
      const viaHerdr = layerOf(seed(), { herdr: { enabled: true } })
      const assertCleared = (fakeFs: ReturnType<typeof seedFs>) => {
        const saved = savedState(fakeFs)
        expect(saved.pending_nudged_at).toBeNull()
        expect(saved.pending_final_grace).toBe(false)
        expect(saved.pending_extended).toBe(false)
      }
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* dispatchWorkflow({ kind: "plan" }, ROOT)
          assertCleared(manual.fakeFs)
        }).pipe(Effect.provide(manual.layer))
        yield* Effect.gen(function* () {
          yield* dispatchWorkflow({ kind: "plan" }, ROOT)
          assertCleared(viaHerdr.fakeFs)
        }).pipe(Effect.provide(viaHerdr.layer))
      })
    },
  )

  test("no-Herdr dispatch also stamps the clock (manual launch still owes wait a deadline)", async () => {
    // This branch tells the operator to launch the role by hand and then
    // call workflow_wait. It offers the same workflow_wait contract as the
    // Herdr-driven branches, so it must not be the one path left with a
    // null deadline that silently falls back to the un-timed default.
    const now = 1_700_000_000_000
    const state = await runDispatch(
      { kind: "plan" },
      { nowMs: now, herdr: { enabled: false } },
    )
    expect(state.pending_started_at).toBe(now)
    expect(state.pending_deadline_ms).toBe(now + 1_500_000)
    expect(state.pending_nudged_at).toBeNull()
    expect(state.pending_extended).toBe(false)
  })

  test("a slow interactive launch does not eat into the role's deadline (pending_started_at anchors after the launch, not before)", async () => {
    // `pending_started_at` is the anchor for both the role's own deadline
    // and wait's 12s liveness grace. Stamping it before
    // `runInteractivePrompt` charges the harness launch itself against the
    // role's working time and burns the grace before `apnea wait` polls
    // even once — one flaky `herdr pane get` then kills a live role.
    const now = 1_700_000_000_000
    const interactiveDelayMs = 30_000 // well over the 12s liveness grace
    const state = await runDispatch(
      { kind: "plan" },
      {
        nowMs: now,
        herdr: {
          enabled: true,
          interactive: {
            pane_id: "pane-1",
            label: "apnea:planner:fake",
            reused: false,
            prompt_accepted: true,
            prompt_attempts: 1,
            last_status: "working",
          },
          interactiveDelayMs,
        },
      },
    )
    expect(state.pending_started_at).toBe(now + interactiveDelayMs)
    // Budget is the role's configured timeout in full — the launch delay
    // must not be deducted from it.
    expect(state.pending_deadline_ms! - state.pending_started_at!).toBe(
      1_500_000,
    )
  })
})

describe("dispatchWorkflow — brief resolution", () => {
  // The packageRoot fix only reaches NEW runs: `start` freezes the value into
  // state.json, so a run begun by a build with the wrong root keeps pointing
  // every brief at the repo's parent even after upgrading. The live root is
  // the repair path when the pinned one has no brief at all.
  itEffect(
    "falls forward to the live package root when the pinned one has no briefs",
    () => {
      const state = baseState({
        step: "planning",
        package_root: "/stale/parent/dir",
      })
      const fsFake = makeFakeFileSystem({
        [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
        // Briefs exist ONLY under the live root, never under the stale one.
        ...briefFiles("/live-pkg"),
      })
      const { layer } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const r = yield* dispatchWorkflow({ kind: "plan" }, ROOT, {
          packageRoot: () => "/live-pkg",
        })
        expect(r.ok).toBe(true)
      }).pipe(Effect.provide(layer))
    },
  )

  // The repair must stay a repair. When BOTH roots hold a brief, the run's
  // pinned root wins: the live install can be a different apnea version whose
  // briefs describe a different artifact layout, and silently swapping
  // mid-run points the role at one protocol while the run's gates expect
  // another. A run keeps the briefs it started with.
  itEffect("prefers the run's pinned briefs when both roots have them", () => {
    const state = baseState({ step: "planning", package_root: "/pinned" })
    const fsFake = makeFakeFileSystem({
      [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
      ...briefFiles("/pinned"),
      ...briefFiles("/live-pkg"),
    })
    const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      const r = yield* dispatchWorkflow({ kind: "plan" }, ROOT, {
        packageRoot: () => "/live-pkg",
      })
      expect(r.ok).toBe(true)
      // The task file names the brief the role must read.
      const taskFile = [...fakeFs.files.keys()].find((k) =>
        k.includes("/.apnea/tasks/"),
      )!
      expect(fakeFs.files.get(taskFile)).toContain("/pinned/briefs/planner.md")
      expect(fakeFs.files.get(taskFile)).not.toContain("/live-pkg")
    }).pipe(Effect.provide(layer))
  })

  // A refusal must not mutate. The brief check originally ran AFTER
  // clear-before-dispatch, so refusing had already renamed the existing
  // artifact to a timestamped .bak — status and wait then saw no artifact,
  // and the content was recoverable only by finding the backup by hand.
  itEffect(
    "a missing-brief refusal leaves the existing artifact untouched",
    () => {
      const state = baseState({ step: "planning" })
      const planAbs = `${ROOT}/.apnea/artifacts/plan.md`
      const fsFake = makeFakeFileSystem({
        [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
        [planAbs]: "---\nstatus: done\n---\nprior plan\n",
        // deliberately no briefs anywhere
      })
      const { layer, fakeFs } = layerOf(fsFake, { herdr: { enabled: false } })
      return Effect.gen(function* () {
        const r = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT, {
            packageRoot: () => "/live-pkg",
          }),
        )
        expectFailure(r, "GateRefused")
        expect(fakeFs.files.get(planAbs)).toContain("prior plan")
        expect(
          [...fakeFs.files.keys()].some((k) => k.includes("plan.md.bak.")),
        ).toBe(false)
      }).pipe(Effect.provide(layer))
    },
  )

  // A pane launched with a prompt pointing at a brief that is not there does
  // not fail: the role simply sits in the pane, and apnea reports a healthy
  // dispatch. Refuse before launching, and name what was tried — each
  // location ONCE. When the pinned and live roots are equal the candidate
  // list must collapse, or the message claims two locations were tried when
  // only one was.
  itEffect("refuses instead of launching, naming each tried path once", () => {
    const state = baseState({ step: "planning", package_root: "/pkg" })
    const fsFake = makeFakeFileSystem({
      [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
      // deliberately no briefs/
    })
    const { layer } = layerOf(fsFake, { herdr: { enabled: false } })
    return Effect.gen(function* () {
      const r = yield* Effect.result(
        dispatchWorkflow({ kind: "plan" }, ROOT, { packageRoot: () => "/pkg" }),
      )
      const e = expectFailure(r, "GateRefused")
      const msg = toToolResult(e).error!
      expect(msg).toContain("no brief for role")
      expect(msg.split("/pkg/briefs/planner.md").length - 1).toBe(1)
      expect(msg).not.toContain(" and ")
    }).pipe(Effect.provide(layer))
  })
})

describe("dispatchWorkflow through the real Herdr adapter", () => {
  for (const outcome of [
    "working",
    "idle",
    "shell",
    "blocked after preparation",
  ] as const) {
    itEffect(`Herdr 0.9.3 silent input acknowledgments: ${outcome}`, () => {
      const f = seedFs(baseState())
      const input: string[] = []
      const closed: string[] = []
      let launched = false
      let sent = false
      const transport: ProcessService = {
        runRaw: () => Effect.die("unexpected raw command"),
        run: ({ args = [] }) =>
          Effect.sync(() => {
            if (args[0] === "pane" && args[1] === "run") {
              const text = args[3]!
              input.push(text)
              if (text.startsWith("You are the planner.")) sent = true
              else launched = true
              return { exitCode: 0, stdout: "", stderr: "" }
            }
            if (args[1] === "send-keys")
              throw Error("Never replay uncertain input")
            if (args[1] === "close") closed.push(args[2]!)
            const status =
              input.includes("/vimmode off") &&
              outcome === "blocked after preparation"
                ? "blocked"
                : launched && outcome === "shell"
                  ? "unknown"
                  : sent && outcome === "working"
                    ? "working"
                    : "idle"
            const data =
              args[1] === "layout"
                ? { layout: { panes: [] } }
                : { pane: { pane_id: "fixture", agent_status: status } }
            return { exitCode: 0, stdout: JSON.stringify(data), stderr: "" }
          }),
      }
      return withHerdrEnvironment(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT)),
          )
          yield* TestClock.adjust(120_000)
          const result = yield* Fiber.join(fiber)
          if (outcome === "shell" || outcome === "blocked after preparation") {
            expect(expectFailure(result, "HerdrError").message).toContain(
              "never reported ready",
            )
            expect(closed).toEqual(["fixture"])
            expect(sent).toBe(false)
            expect(savedState(f).pending_artifact).toBeNull()
          } else {
            if (Result.isFailure(result)) throw result.failure
            expect(
              input.filter((text) => text.startsWith("You are the planner.")),
            ).toHaveLength(1)
            expect(result.success.data?.launch).toMatchObject({
              prompt_accepted: outcome === "working",
              prompt_attempts: 1,
            })
            if (outcome === "idle")
              expect(result.success.ok && result.success.message).toContain(
                "acceptance unconfirmed",
              )
            expect(savedState(f).pending_pane_id).toBe("fixture")
            expect(closed).toEqual([])
          }
        }).pipe(
          Effect.provide(
            liveHerdrLayer(
              f,
              transport,
              outcome === "blocked after preparation"
                ? makeHerdrLive({
                    beforeInteractivePrompt: () => "/vimmode off",
                  })
                : HerdrLive,
            ),
          ),
        ),
      )
    })
  }
  for (const failure of [null, "persistence", "split"] as const) {
    itEffect(
      failure
        ? `cancellation with failed ${failure} restores the prior run`
        : "cancellation during a split response saves the created pane for recovery",
      () => {
        let saves = 0
        const fakeFs = makeFakeFileSystem(
          {
            [statePath(ROOT)]:
              `${JSON.stringify(baseState({ required_rework: "plan" }), null, 2)}\n`,
            [`${ROOT}/.apnea/artifacts/plan.md`]: "prior plan",
            ...briefFiles("/pkg"),
          },
          {
            failWrite: (path) =>
              failure === "persistence" &&
              path === statePath(ROOT) &&
              ++saves === 2
                ? new Error("ownership save failed")
                : null,
          },
        )
        const before = new Map(fakeFs.files)
        return withHerdrEnvironment(
          Effect.gen(function* () {
            const created = yield* Latch.make()
            const response = yield* Latch.make()
            let sent = false
            let closed = false
            const processService: ProcessService = {
              runRaw: () => Effect.die("unexpected raw command"),
              run: ({ args = [] }) =>
                Effect.gen(function* () {
                  if (args[1] === "split") {
                    yield* created.open
                    yield* response.await
                    if (failure === "split") {
                      return yield* Effect.fail(
                        new ProcessExitError(
                          "herdr pane split",
                          1,
                          "",
                          "split refused",
                        ),
                      )
                    }
                  }
                  if (args[1] === "run") sent = true
                  if (args[1] === "close") closed = true
                  const json =
                    args[1] === "layout"
                      ? { layout: { panes: [] } }
                      : {
                          pane: {
                            pane_id: "created-pane",
                            agent_status: "idle",
                          },
                        }
                  return {
                    exitCode: 0,
                    stdout: JSON.stringify(json),
                    stderr: "",
                  }
                }),
            }
            yield* Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(
                dispatchWorkflow({ kind: "plan" }, ROOT),
              )
              yield* created.await
              const abort = yield* Effect.forkChild(Fiber.interrupt(fiber), {
                startImmediately: true,
              })
              yield* response.open
              yield* Fiber.join(abort)
              expect(sent).toBe(false)
              if (failure) {
                expect(closed).toBe(failure === "persistence")
                if (failure === "persistence")
                  expectRollbackRetainingPane(fakeFs, before, "created-pane")
                else expect(fakeFs.files).toEqual(before)
                const retry = layerOf(fakeFs)
                const result = yield* dispatchWorkflow(
                  { kind: "plan" },
                  ROOT,
                ).pipe(Effect.provide(retry.layer))
                expect(result.ok).toBe(true)
                expect(retry.herdr.interactiveCalls).toHaveLength(1)
                return
              }
              expect(savedState(fakeFs).pending_pane_id).toBe("created-pane")
              expect(taskFiles(fakeFs)).toHaveLength(1)
              expectFailure(
                yield* Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT)),
                "GateRefused",
              )
              const recovered = layerOf(fakeFs, {
                herdr: { pane: () => ({ ok: false, missing: true }) },
              })
              const result = yield* dispatchWorkflow(
                { kind: "plan", redeliver: true },
                ROOT,
              ).pipe(Effect.provide(recovered.layer))
              expect(result.ok).toBe(true)
              expect(recovered.herdr.interactiveCalls).toHaveLength(1)
            }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService)))
          }),
        )
      },
    )
  }

  itEffect(
    "failed pane persistence prevents delivery and restores the previous run state",
    () => {
      const state = baseState()
      let saves = 0
      const fakeFs = makeFakeFileSystem(
        {
          [statePath(ROOT)]: `${JSON.stringify(state, null, 2)}\n`,
          ...briefFiles("/pkg"),
        },
        {
          failWrite: (path) =>
            path === statePath(ROOT) && ++saves === 2
              ? new Error("pane ownership disk full")
              : null,
        },
      )
      const before = new Map(fakeFs.files)
      const commands: string[][] = []
      const processService: ProcessService = {
        runRaw: () => Effect.die("unexpected raw command"),
        run: ({ args = [] }) =>
          Effect.sync(() => {
            commands.push([...args])
            const json =
              args[1] === "layout"
                ? { layout: { panes: [] } }
                : { pane: { pane_id: "new-pane", agent_status: "idle" } }
            return { exitCode: 0, stdout: JSON.stringify(json), stderr: "" }
          }),
      }
      return withHerdrEnvironment(
        Effect.gen(function* () {
          const result = yield* Effect.result(
            dispatchWorkflow({ kind: "plan" }, ROOT),
          )
          const failure = expectFailure(result, "HerdrError")
          expect(failure.message).toContain("pane ownership disk full")
          expect(commands.some((args) => args[1] === "run")).toBe(false)
          expect(commands.filter((args) => args[1] === "close")).toEqual([
            ["pane", "close", "new-pane"],
          ])
          expectRollbackRetainingPane(fakeFs, before, "new-pane")
        }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService))),
      )
    },
  )

  itEffect(
    "a readiness failure closes only the new pane and restores the prior task state",
    () => {
      const fakeFs = seedFs(baseState({ required_rework: "plan" }), {
        [`${ROOT}/.apnea/artifacts/plan.md`]: "prior plan",
      })
      const before = new Map(fakeFs.files)
      const closed: string[] = []
      let launched = false
      let taskSent = false
      const processService: ProcessService = {
        runRaw: () => Effect.die("unexpected raw command"),
        run: ({ args = [] }) =>
          Effect.sync(() => {
            if (args[1] === "close") closed.push(args[2] ?? "")
            if (args[1] === "run") {
              launched = true
              taskSent = args[3]?.startsWith("You are") ?? false
            }
            if (args[1] === "get" && launched)
              return { exitCode: 0, stdout: "not-json", stderr: "" }
            const json =
              args[1] === "layout"
                ? { layout: { panes: [] } }
                : { pane: { pane_id: "new-pane", agent_status: "idle" } }
            return { exitCode: 0, stdout: JSON.stringify(json), stderr: "" }
          }),
      }
      return withHerdrEnvironment(
        Effect.gen(function* () {
          const result = yield* Effect.result(
            dispatchWorkflow({ kind: "plan" }, ROOT),
          )
          const failure = expectFailure(result, "HerdrError")
          expect(failure.message).toContain("malformed JSON")
          expect(taskSent).toBe(false)
          expect(closed).toEqual(["new-pane"])
          expectRollbackRetainingPane(fakeFs, before, "new-pane")
        }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService))),
      )
    },
  )

  itEffect(
    "cancellation while starting a new pane preserves acquired ownership",
    () => {
      const fakeFs = seedFs(baseState())
      return withHerdrEnvironment(
        Effect.gen(function* () {
          const starting = yield* Latch.make()
          let label = ""
          let taskSent = false
          const processService: ProcessService = {
            runRaw: () => Effect.die("unexpected raw command"),
            run: ({ args = [] }) =>
              Effect.gen(function* () {
                if (args[1] === "run") {
                  taskSent = args[3]?.startsWith("You are") ?? false
                  yield* starting.open
                  return yield* Effect.never
                }
                if (args[1] === "rename") label = args[3] ?? ""
                const json =
                  args[1] === "layout"
                    ? { layout: { panes: [] } }
                    : { pane: { pane_id: "new-pane", agent_status: "idle" } }
                return { exitCode: 0, stdout: JSON.stringify(json), stderr: "" }
              }),
          }
          yield* Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              dispatchWorkflow({ kind: "plan" }, ROOT),
            )
            yield* starting.await
            yield* Fiber.interrupt(fiber)
            expect(taskSent).toBe(false)
            expect(savedState(fakeFs).pending_pane_id).toBe("new-pane")
            expect(savedState(fakeFs).pending_pane_label).toBe(label)
            expect(taskFiles(fakeFs)).toHaveLength(1)
          }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService)))
        }),
      )
    },
  )

  itEffect(
    "failed readiness cleanup retains the orphan for abandon preview and stop",
    () => {
      const fakeFs = seedFs(baseState({ required_rework: "plan" }))
      let launched = false
      let readinessFailed = false
      const closed: string[] = []
      const processService: ProcessService = {
        runRaw: () => Effect.die("unexpected raw command"),
        run: ({ args = [] }) =>
          Effect.gen(function* () {
            if (args[1] === "close") {
              closed.push(args[2] ?? "")
              return yield* Effect.fail(
                new ProcessExitError("herdr pane close", 1, "", "close denied"),
              )
            }
            if (args[1] === "run") launched = true
            if (args[1] === "get" && launched && !readinessFailed) {
              readinessFailed = true
              return { exitCode: 0, stdout: "not-json", stderr: "" }
            }
            const json =
              args[1] === "layout"
                ? { layout: { panes: [] } }
                : { pane: { pane_id: "orphan-pane", agent_status: "idle" } }
            return { exitCode: 0, stdout: JSON.stringify(json), stderr: "" }
          }),
      }
      return withHerdrEnvironment(
        Effect.gen(function* () {
          const failure = expectFailure(
            yield* Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT)),
            "HerdrError",
          )
          expect(failure.details?.pane_cleanup).toBe("failed")
          const restored = savedState(fakeFs)
          expect(restored.pending_artifact).toBeNull()
          expect(restored.required_rework).toBe("plan")
          expect(restored.acquired_panes).toEqual([
            { pane_id: "orphan-pane", label: expect.any(String) },
          ])
          expect(restored.last_error).toContain("close denied")
          const preview = yield* abandonWorkflow({}, ROOT)
          if (!preview.ok || typeof preview.data?.confirmation !== "string")
            throw new Error("missing preview")
          expect(preview.data.acquired_panes).toEqual(restored.acquired_panes)
          expect(preview.data.last_error).toContain("close denied")
          expectFailure(
            yield* Effect.result(
              abandonWorkflow(
                { confirm: preview.data.confirmation, stop_panes: true },
                ROOT,
              ),
            ),
            "GateRefused",
          )
          expect(closed).toEqual(["orphan-pane", "orphan-pane"])
          expect(fakeFs.files.has(statePath(ROOT))).toBe(true)
        }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService))),
      )
    },
  )

  for (const stage of ["submission", "acceptance"] as const) {
    itEffect(
      `cancellation during ${stage} retains the pane needed for recovery`,
      () => {
        const fakeFs = seedFs(
          baseState({
            role_panes: {
              planner: {
                pane_id: "role-pane",
                label: "apnea:planner:existing",
                profile_fingerprint: '["pi",["pi"]]',
              },
            },
          }),
        )
        return withHerdrEnvironment(
          Effect.gen(function* () {
            const sending = yield* Latch.make()
            let sent = false
            const processService: ProcessService = {
              runRaw: () => Effect.die("unexpected raw command"),
              run: ({ args = [] }) =>
                Effect.gen(function* () {
                  if (args[1] === "run") sent = true
                  if (
                    sent &&
                    ((stage === "submission" && args[1] === "run") ||
                      (stage === "acceptance" && args[1] === "get"))
                  ) {
                    yield* sending.open
                    return yield* Effect.never
                  }
                  return {
                    exitCode: 0,
                    stdout: JSON.stringify({ pane: { agent_status: "idle" } }),
                    stderr: "",
                  }
                }),
            }
            yield* Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(
                dispatchWorkflow({ kind: "plan" }, ROOT),
              )
              yield* TestClock.adjust(2500)
              yield* sending.await
              const beforeAbort = savedState(fakeFs)
              yield* Fiber.interrupt(fiber)
              expect(beforeAbort.pending_pane_id).toBe("role-pane")
              expect(beforeAbort.pending_pane_label).toBe(
                "apnea:planner:existing",
              )
              expect(savedState(fakeFs).pending_pane_id).toBe("role-pane")
              expect(savedState(fakeFs).pending_artifact).toBe(
                ".apnea/artifacts/plan.md",
              )
              expect(taskFiles(fakeFs)).toHaveLength(1)
              const retry = yield* Effect.result(
                dispatchWorkflow({ kind: "plan" }, ROOT),
              )
              expectFailure(retry, "GateRefused")
            }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService)))
          }),
        )
      },
    )
  }

  itEffect("a failed acceptance query cannot discard a delivered task", () => {
    const fakeFs = seedFs(baseState())
    let sent = false
    let label = ""
    const commands: string[][] = []
    const processService: ProcessService = {
      runRaw: () => Effect.die("unexpected raw command"),
      run: ({ args = [] }) =>
        Effect.sync(() => {
          commands.push([...args])
          let json: unknown = {}
          if (args[1] === "layout") {
            json = { layout: { panes: [] } }
          } else if (args[1] === "split") {
            json = { pane: { pane_id: "role-pane" } }
          } else if (args[1] === "rename") {
            label = args[3] ?? ""
          } else if (args[1] === "run" && args[3]?.startsWith("You are")) {
            sent = true
          } else if (args[1] === "get") {
            if (sent) return { exitCode: 0, stdout: "not-json", stderr: "" }
            json = { pane: { agent_status: "idle", label } }
          }
          return { exitCode: 0, stdout: JSON.stringify(json), stderr: "" }
        }),
    }
    return withHerdrEnvironment(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.result(dispatchWorkflow({ kind: "plan" }, ROOT)),
        )
        yield* TestClock.adjust(2500)
        const failure = expectFailure(yield* Fiber.join(fiber), "HerdrError")
        expect(failure.message).toContain("malformed JSON")
        expect(failure.details?.pending_preserved).toBe(true)
        expect(sent).toBe(true)
        expect(taskFiles(fakeFs)).toHaveLength(1)
        expect(savedState(fakeFs).pending_artifact).toBe(
          ".apnea/artifacts/plan.md",
        )
        expect(savedState(fakeFs).pending_pane_id).toBe("role-pane")
        expect(savedState(fakeFs).pending_pane_label).toBe(label)
        expect(commands.some((args) => args[1] === "close")).toBe(false)
        const retry = yield* Effect.result(
          dispatchWorkflow({ kind: "plan" }, ROOT),
        )
        expectFailure(retry, "GateRefused")
        expect(
          commands.filter(
            (args) => args[1] === "run" && args[3]?.startsWith("You are"),
          ),
        ).toHaveLength(1)
        fakeFs.files.set(
          `${ROOT}/.apnea/artifacts/plan.md`,
          "---\nstatus: done\n---\n# Plan\n",
        )
        const completed = yield* waitWorkflow({}, ROOT)
        expect(completed.ok).toBe(true)
        expect(savedState(fakeFs).step).toBe("plan_review")
        expect(savedState(fakeFs).pending_artifact).toBeNull()
      }).pipe(Effect.provide(liveHerdrLayer(fakeFs, processService))),
    )
  })
})

describe("stalled code reviews", () => {
  const gate = "phase-01/code_review"
  const review = ".apnea/artifacts/phase-01/round-2/code-review.md"
  const rejected =
    "---\nstatus: done\nverdict: CHANGES_REQUIRED\n---\nThe acceptance test still fails."
  const pending = (extra: Partial<RunState> = {}) =>
    baseState({
      step: "code_review",
      rounds: { [gate]: 2 },
      pending_artifact: review,
      pending_role: "reviewer",
      reviewer_tree_fingerprint: "same",
      current_phase_package:
        ".apnea/artifacts/phase-01/round-1/phase-package.md",
      phase_review_progress: {
        rejected_tree: "same",
        recovery_round: null,
        decision: null,
      },
      ...extra,
    })
  itEffect(
    "the same rejected change goes back to the planner once, then a human decides",
    () => {
      const fs = seedFs(pending(), { [ROOT + "/" + review]: rejected })
      const { layer } = layerOf(fs, {
        vcs: { fingerprint: "same" },
        cfg: { ...INTERACTIVE_CFG, review_round_cap: 5 },
        herdr: { enabled: false },
      })
      return Effect.gen(function* () {
        const result = yield* waitWorkflow({}, ROOT)
        expect(result.data?.next_args).toEqual({ kind: "phase_package" })
        for (const kind of ["phase_package", "code", "code_review"] as const) {
          const sent = yield* dispatchWorkflow({ kind }, ROOT)
          expect(sent.data?.round).toBe(3)
          fs.files.set(
            ROOT + "/" + sent.data?.artifact,
            kind === "code_review"
              ? rejected
              : "---\nstatus: done\n---\nTried another approach.",
          )
          const response = yield* waitWorkflow({}, ROOT)
          if (kind === "code_review") {
            expect(response.data?.human_next).toContain(
              "apnea reset-rounds " + gate,
            )
            expect(response.data?.next).toBeUndefined()
          }
        }
        const refused = yield* Effect.result(
          dispatchWorkflow({ kind: "code" }, ROOT),
        )
        expect(expectFailure(refused, "GateRefused").gate).toBe(
          "scope_decision",
        )
        yield* resetRoundsWorkflow({ gate }, ROOT)
        expect(savedState(fs).phase_review_progress).toBeUndefined()
        expect(
          (yield* dispatchWorkflow({ kind: "code" }, ROOT)).data?.round,
        ).toBe(4)
        expect(fs.files.get(ROOT + "/" + review)).toBe(rejected)
      }).pipe(Effect.provide(layer))
    },
  )
  for (const [progress, kind] of [
    ["advanced", "code"],
    ["stalled", "phase_package"],
    ["invalid", null],
  ] as const)
    itEffect(
      `explicit review progress ${progress} is validated before assigning rework`,
      () => {
        const fs = seedFs(pending(), {
          [ROOT + "/" + review]: rejected.replace(
            "status: done",
            "status: done\nprogress: " + progress,
          ),
        })
        const { layer } = layerOf(fs, { vcs: { fingerprint: "same" } })
        return Effect.gen(function* () {
          const result = yield* Effect.result(waitWorkflow({}, ROOT))
          if (!kind) {
            expectFailure(result, "ArtifactInvalid")
            expect(savedState(fs).pending_artifact).toBe(review)
            return
          }
          if (Result.isFailure(result)) throw result.failure
          expect(result.success.data?.next_args).toEqual({ kind })
        }).pipe(Effect.provide(layer))
      },
    )
  itEffect(
    "planner recovery never adds a round beyond the configured human allowance",
    () => {
      const fs = seedFs(pending(), { [ROOT + "/" + review]: rejected })
      const { layer } = layerOf(fs, {
        vcs: { fingerprint: "same" },
        cfg: { ...INTERACTIVE_CFG, review_round_cap: 2 },
        herdr: { enabled: false },
      })
      return Effect.gen(function* () {
        const result = yield* waitWorkflow({}, ROOT)
        expect(result.data?.human_next).toContain("apnea reset-rounds " + gate)
        const denied = yield* Effect.result(
          dispatchWorkflow({ kind: "phase_package" }, ROOT),
        )
        expect(expectFailure(denied, "GateRefused").gate).toBe("round_cap")
        yield* resetRoundsWorkflow({ gate }, ROOT)
        const sent = yield* dispatchWorkflow({ kind: "phase_package" }, ROOT)
        expect(sent.data?.round).toBe(3)
        expect(fs.files.get(ROOT + "/" + sent.data?.task)).toContain(review)
      }).pipe(Effect.provide(layer))
    },
  )
})
