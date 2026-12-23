import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { runBoundedCommand } from "./bounded-process.ts"

// Ask the same project graph used by affected CI. A unit test for one
// adapter cannot exercise a daemon shared by both hosts.
test.each([
  "packages/pi-music-dock/extensions/music-dock/index.ts",
  "packages/opencode-music-player/index.tsx",
  "packages/music-core/session/coordinator.ts",
])(
  "a change to %s selects cross-host playback tests",
  async (file) => {
    const result = await runBoundedCommand(
      [
        "bunx",
        "nx",
        "show",
        "projects",
        "--affected",
        "--with-target=test",
        "--json",
        `--files=${file}`,
      ],
      {
        cwd: resolve(import.meta.dir, ".."),
        timeoutMs: 30_000,
        label: "check affected music tests",
      },
    )
    expect(result.exitCode, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toContain("music-host-integration")
  },
  35_000,
)
