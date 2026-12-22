import * as path from "node:path"
import { randomUUID } from "node:crypto"
import { Clock, Context, Effect, Layer, Result } from "effect"
import {
  apneaRoot,
  artifactsDir,
  statePath,
  tasksDir,
} from "../domain/paths.ts"
import { ConfigError, NoRunState, StateCorrupt } from "../errors.ts"
import type { RunState } from "../domain/types.ts"
import { decodeRunState } from "../schema/state.ts"
import {
  FileSystem,
  PERSISTED_INPUT_MAX_BYTES,
  type FileSystemService,
} from "./file-system.ts"

export interface RunStoreService {
  readonly load: (
    root: string,
  ) => Effect.Effect<RunState | null, StateCorrupt | ConfigError>
  readonly save: (
    state: RunState,
    root: string,
  ) => Effect.Effect<void, ConfigError>
  readonly require: (
    root: string,
  ) => Effect.Effect<RunState, NoRunState | StateCorrupt | ConfigError>
  readonly completed: (root: string) => Effect.Effect<
    {
      runs: Array<{ state: RunState; completedAt: number }>
      unreadable: number
    },
    ConfigError
  >
  readonly archive: (
    root: string,
    outcome: "completed" | "abandoned",
    audit?: unknown,
  ) => Effect.Effect<string, NoRunState | ConfigError>
}

export class RunStore extends Context.Service<RunStore, RunStoreService>()(
  "apnea/RunStore",
) {}

function ensureApneaDirs(
  fs: FileSystemService,
  root: string,
  runId?: string,
): Effect.Effect<void, ConfigError> {
  const dirs = [
    apneaRoot(root),
    artifactsDir(root, runId),
    tasksDir(root, runId),
    path.join(artifactsDir(root, runId), "plan-review"),
  ]
  return Effect.forEach(dirs, (d) => fs.mkdirProject(root, d), {
    discard: true,
  })
}

export const RunStoreLive = Layer.effect(
  RunStore,
  Effect.gen(function* () {
    const fs = yield* FileSystem

    const load = (
      root: string,
      p = statePath(root),
    ): Effect.Effect<RunState | null, StateCorrupt | ConfigError> =>
      Effect.gen(function* () {
        const present = yield* fs.projectPathExists(root, p)
        if (!present) return null
        const text = yield* fs.readProjectFile(root, p).pipe(
          Effect.mapError(
            (error) =>
              new StateCorrupt({
                path: p,
                message: error.message,
              }),
          ),
        )
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch (e) {
          return yield* new StateCorrupt({
            path: p,
            message: e instanceof Error ? e.message : String(e),
          })
        }
        const decoded = decodeRunState(json, p)
        if (Result.isFailure(decoded)) {
          return yield* decoded.failure
        }
        return decoded.success
      })

    const save = (
      state: RunState,
      root: string,
    ): Effect.Effect<void, ConfigError> =>
      Effect.gen(function* () {
        yield* ensureApneaDirs(fs, root, state.run_id)
        const p = statePath(root)
        const { run_id, acquired_panes, ...fields } = state
        const body = `${JSON.stringify({ ...fields, run_id, acquired_panes }, null, 2)}\n`
        // Recovery must be able to read exactly what the next save will publish.
        if (Buffer.byteLength(body) > PERSISTED_INPUT_MAX_BYTES)
          return yield* new ConfigError({
            path: p,
            message: "run state exceeds the read limit",
          })
        const checked = decodeRunState(JSON.parse(body), p)
        if (Result.isFailure(checked))
          return yield* new ConfigError({
            path: p,
            message: `refusing to save invalid run state: ${checked.failure.message}`,
          })
        yield* fs.writeProjectFile(root, p, body)
      })

    const require = (
      root: string,
    ): Effect.Effect<RunState, NoRunState | StateCorrupt | ConfigError> =>
      Effect.gen(function* () {
        const s = yield* load(root)
        if (!s) return yield* new NoRunState({})
        return s
      })

    const completed = Effect.fn("RunStore.completed")(function* (root: string) {
      const dir = apneaRoot(root)
      const runs: Array<{ state: RunState; completedAt: number }> = []
      let unreadable = 0
      if (!(yield* fs.projectPathExists(root, dir))) return { runs, unreadable }
      const names = yield* fs.listProjectDirectory(root, dir)
      const entries = names
        .flatMap((name) => {
          const match =
            /^state\.json\.completed\.(\d{1,15})\.[a-f0-9-]{36}$/.exec(name)
          return match ? [{ name, completedAt: Number(match[1]) }] : []
        })
        .sort((left, right) => right.completedAt - left.completedAt)
      for (const { name, completedAt } of entries.slice(0, 20)) {
        const result = yield* Effect.result(load(root, path.join(dir, name)))
        if (Result.isFailure(result) || result.success?.step !== "done") {
          unreadable++
          continue
        }
        runs.push({ state: result.success, completedAt })
      }
      return { runs, unreadable }
    })

    const archive = (
      root: string,
      outcome: "completed" | "abandoned",
      audit?: unknown,
    ): Effect.Effect<string, NoRunState | ConfigError> =>
      Effect.gen(function* () {
        const p = statePath(root)
        const present = yield* fs.projectPathExists(root, p)
        if (!present) return yield* new NoRunState({})
        const millis = yield* Clock.currentTimeMillis
        const bak = `${p}.${outcome}.${millis}.${randomUUID()}`
        if (yield* fs.projectPathExists(root, bak))
          return yield* new ConfigError({
            message: "archive collision; active state retained",
            path: bak,
          })
        if (audit !== undefined)
          yield* fs.writeProjectFile(
            root,
            `${bak}.audit.json`,
            `${JSON.stringify(audit, null, 2)}\n`,
          )
        yield* fs.archiveProjectFile(root, p, bak)
        return bak
      })

    return RunStore.of({ load, save, require, archive, completed })
  }),
)
