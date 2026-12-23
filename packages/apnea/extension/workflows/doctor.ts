import { basename } from "node:path"
import { Effect, Result } from "effect"
import { ok } from "../result.ts"
import { Config } from "../services/config.ts"
import { Herdr } from "../services/herdr.ts"
import { Vcs } from "../services/vcs.ts"

export const doctorWorkflow = Effect.fn("Apnea.doctor")(function* (
  root: string,
  onPath: (exe: string) => boolean,
) {
  const vcs = yield* (yield* Vcs).detect(root)
  const vcsAvailable = vcs !== null && onPath(vcs)
  const config = yield* Effect.result((yield* Config).inspect(root))
  const settings = Result.isSuccess(config) ? config.success : null
  const herdr = yield* Herdr
  const inside = yield* herdr.enabled
  const availability = yield* Effect.result(herdr.availability)
  const dispatch = Result.isFailure(availability)
    ? "blocked"
    : availability.success === "available"
      ? "interactive"
      : "manual"
  // Launch arguments, model credentials and raw pane output are private.
  const roles = Object.fromEntries(
    ["planner", "reviewer", "coder"].map((role) => {
      const profile = settings?.roles[role]?.profile
      const spec = profile ? settings?.profiles[profile] : undefined
      const exe = spec?.cmd_interactive?.[0]
      const status = !profile
        ? "missing_binding"
        : !spec
          ? "unknown_profile"
          : !exe?.trim()
            ? "missing_interactive_command"
            : onPath(exe)
              ? "available"
              : "missing_executable"
      return [
        role,
        {
          profile: profile ?? null,
          executable: exe ? basename(exe) : null,
          status,
        },
      ] as const
    }),
  )
  const incompleteProfiles = Object.entries(settings?.profiles ?? {})
    .filter(
      ([, profile]) =>
        !profile.cmd_interactive?.[0]?.trim() &&
        !profile.cmd_oneshot?.[0]?.trim(),
    )
    .map(([name]) => name)
  const ready =
    incompleteProfiles.length === 0 &&
    vcsAvailable &&
    dispatch !== "blocked" &&
    Object.values(roles).every((r) => r.status === "available")
  return ok(
    ready
      ? `Local checks passed. Dispatch is ${dispatch}. Model access is unverified.`
      : "Check the repository, role bindings and missing executables before starting.",
    {
      ready,
      vcs,
      vcs_available: vcsAvailable,
      roles,
      ...(incompleteProfiles.length
        ? { incomplete_profiles: incompleteProfiles }
        : {}),
      dispatch,
      herdr: {
        installed: onPath("herdr"),
        context: !inside
          ? "outside"
          : dispatch === "interactive"
            ? "active"
            : dispatch === "blocked"
              ? "query_failed"
              : "stale_or_missing",
      },
      model_access: "unverified",
      ...(!settings
        ? {
            config_error:
              "Missing or invalid configuration. Check the project overlay and global profiles with apnea setup.",
          }
        : {}),
    },
  )
})
