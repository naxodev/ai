import * as os from "node:os"
import { Context, Effect, Layer, Result } from "effect"
import { globalConfigPath, projectConfigPath } from "../domain/paths.ts"
import { ConfigError } from "../errors.ts"
import {
  ROLE_MODE,
  type ApneaConfig,
  type Role,
  type RoleMode,
} from "../domain/types.ts"
import {
  applyProjectConfig,
  decodeGlobalConfig,
  decodeProjectConfig,
  resolveRoleCmdResult,
  validateRoleBindings,
} from "../schema/config.ts"
import { FileSystem } from "./file-system.ts"

export interface ConfigService {
  /** Decoded settings for diagnostics, before enforcing every role binding. */
  readonly inspect: (root: string) => Effect.Effect<ApneaConfig, ConfigError>
  readonly load: (root: string) => Effect.Effect<ApneaConfig, ConfigError>
  readonly resolveRoleCmd: (
    cfg: ApneaConfig,
    role: Role,
    mode?: RoleMode,
  ) => Effect.Effect<string[], ConfigError>
}

export class Config extends Context.Service<Config, ConfigService>()(
  "apnea/Config",
) {}

function parseJson(
  text: string,
  filePath: string,
): Effect.Effect<unknown, ConfigError> {
  return Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (e) =>
      new ConfigError({
        message: `invalid JSON at ${filePath}: ${e instanceof Error ? e.message : String(e)}`,
        path: filePath,
      }),
  })
}

export const ConfigLive = Layer.effect(
  Config,
  Effect.gen(function* () {
    const fs = yield* FileSystem

    const readSettings = (
      root: string,
      mode: "runtime" | "diagnostics",
    ): Effect.Effect<ApneaConfig, ConfigError> =>
      Effect.gen(function* () {
        const trustedHome = os.homedir()
        const gPath = globalConfigPath(trustedHome)
        const gPresent = yield* fs.exists(gPath)
        if (!gPresent) {
          return yield* new ConfigError({
            message: `missing global config at ${gPath}. Run apnea-setup / create profiles there.`,
            path: gPath,
          })
        }
        const gText = yield* fs.readTrustedGlobalFile(trustedHome, gPath)
        const gRaw = yield* parseJson(gText, gPath)
        const gDecoded = decodeGlobalConfig(gRaw, mode)
        if (Result.isFailure(gDecoded)) {
          return yield* gDecoded.failure
        }
        let cfg = gDecoded.success

        const pPath = projectConfigPath(root)
        const pPresent = yield* fs.projectPathExists(root, pPath)
        if (pPresent) {
          const pText = yield* fs.readProjectFile(root, pPath)
          const pRaw = yield* parseJson(pText, pPath)
          const pDecoded = decodeProjectConfig(pRaw)
          if (Result.isFailure(pDecoded)) {
            return yield* pDecoded.failure
          }
          cfg = applyProjectConfig(cfg, pDecoded.success)
        }

        return cfg
      })

    const inspect = (root: string) => readSettings(root, "diagnostics")
    const load = (root: string) =>
      Effect.gen(function* () {
        const validated = validateRoleBindings(
          yield* readSettings(root, "runtime"),
        )
        if (Result.isFailure(validated)) {
          return yield* validated.failure
        }
        return validated.success
      })

    const resolveRoleCmd = (
      cfg: ApneaConfig,
      role: Role,
      mode: RoleMode = ROLE_MODE[role],
    ): Effect.Effect<string[], ConfigError> =>
      Effect.gen(function* () {
        const resolved = resolveRoleCmdResult(cfg, role, mode)
        if (Result.isFailure(resolved)) {
          return yield* resolved.failure
        }
        return resolved.success
      })

    return Config.of({ inspect, load, resolveRoleCmd })
  }),
)
