import { expect, test } from "bun:test"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"

type AuditLock = { packages: Record<string, [string, ...unknown[]]> }

test("CodeQL steps share a version so analysis can read the initialization configuration", async () => {
  const workflow = await Bun.file(
    new URL("../.github/workflows/security.yml", import.meta.url),
  ).text()
  const versions = [
    ...workflow.matchAll(/^\s*uses:\s*github\/codeql-action\/[\w-]+@(\S+)/gm),
  ].map(([, version]) => version)

  expect(versions.length).toBeGreaterThan(1)
  expect(new Set(versions).size).toBe(1)
})

test("security overrides remove all affected serializer and TOML resolutions", async () => {
  const manifest = (await Bun.file("package.json").json()) as {
    overrides: Record<string, string>
  }
  const lock = Bun.JSONC.parse(await Bun.file("bun.lock").text()) as AuditLock
  const resolutions = Object.values(lock.packages).map(([name]) => name)
  // A nested affected copy defeats the override even when the root copy is fixed.
  for (const [name, version] of [
    ["seroval", "1.6.12"],
    ["smol-toml", "1.9.0"],
  ] as const) {
    expect(manifest.overrides[name]).toBe(version)
    expect(resolutions.filter((value) => value.startsWith(`${name}@`))).toEqual(
      [`${name}@${version}`],
    )
  }
  expect(resolutions.filter((value) => value.startsWith("solid-js@"))).toEqual([
    "solid-js@1.9.17",
  ])
})

test("Solid's serializer still round-trips typed arrays and collections with the security override", () => {
  const require = createRequire(
    join(process.cwd(), "packages/opencode-music-player/package.json"),
  )
  const solidRequire = createRequire(require.resolve("solid-js"))
  const seroval = solidRequire("seroval") as {
    toJSON(value: unknown): unknown
    fromJSON(value: unknown): unknown
  }
  const value = {
    bytes: new Uint8Array([0, 127, 255]),
    labels: new Set(["artwork", "track"]),
    metadata: new Map([["title", "Track"]]),
  }

  expect(seroval.fromJSON(seroval.toJSON(value))).toEqual(value)
})

test("Solid's serializer rejects array-like backing buffers while preserving valid views", () => {
  const require = createRequire(
    join(process.cwd(), "packages/opencode-music-player/package.json"),
  )
  const solidRequire = createRequire(require.resolve("solid-js"))
  const seroval = solidRequire("seroval") as {
    toJSON(value: unknown): { t: Record<string, unknown> }
    fromJSON(value: unknown): unknown
  }
  const valid = seroval.toJSON(new Uint8Array([1, 2, 3]))
  expect(seroval.fromJSON(valid)).toEqual(new Uint8Array([1, 2, 3]))
  const backing = valid.t.f as { i: number }
  valid.t.f = {
    ...seroval.toJSON({ length: 3 }).t,
    i: backing.i,
  }
  // A small array-like object reproduces the allocation path without an OOM payload.
  expect(() => seroval.fromJSON(valid)).toThrow()
})

test("Nx's installed TOML parser is patched and preserves dotted keys, tables, and dates", async () => {
  const require = createRequire(import.meta.url)
  const nxRequire = createRequire(require.resolve("nx/package.json"))
  const installed = (await Bun.file(
    join(dirname(nxRequire.resolve("smol-toml")), "../package.json"),
  ).json()) as { version: string }
  // Compatibility alone cannot detect a stale link to the affected parser.
  expect(installed.version).toBe("1.9.0")
  const toml = nxRequire("smol-toml") as {
    parse(input: string): Record<string, unknown>
    stringify(value: Record<string, unknown>): string
  }
  const manifest = toml.parse(`
package.name = "fixture"
package.version = "0.1.0"
date = 2026-10-09
[[bin]]
name = "fixture"
path = "src/main.rs"
[dependencies]
serde = { version = "1.0", features = ["derive"] }
`)
  expect(manifest).toMatchObject({
    package: { name: "fixture", version: "0.1.0" },
    bin: [{ name: "fixture", path: "src/main.rs" }],
    dependencies: { serde: { version: "1.0", features: ["derive"] } },
  })
  // 1.9 returns null-prototype tables. Consumers must retain data through a round trip.
  expect(toml.parse(toml.stringify(manifest))).toEqual(manifest)
})

test("the workspace audits all transitive dependencies, including the cache policy", async () => {
  const pkg = (await Bun.file("package.json").json()) as {
    scripts: Record<string, string>
  }
  expect(pkg.scripts["security:check"]).toMatch(/&& bun audit$/)
  const lock = Bun.JSONC.parse(await Bun.file("bun.lock").text()) as AuditLock
  const cache = Object.values(lock.packages)
    .map(([v]) => v)
    .filter((v) => v.startsWith("http-cache-semantics@"))
  expect(cache).toContain("http-cache-semantics@4.3.0")
  expect(cache).not.toContain("http-cache-semantics@4.2.0")
})

test("Nx project matching still expands alternatives and handles directory boundaries", () => {
  const nxRequire = createRequire(
    createRequire(import.meta.url).resolve("nx/package.json"),
  )
  const glob = nxRequire("minimatch") as {
    braceExpand(pattern: string): string[]
    minimatch(path: string, pattern: string): boolean
  }
  expect(glob.braceExpand("packages/{apnea,pi-apnea}")).toEqual([
    "packages/apnea",
    "packages/pi-apnea",
  ])
  expect(
    glob.minimatch(
      "packages/apnea/extension/api.ts",
      "packages/{apnea,pi-apnea}/**/*.ts",
    ),
  ).toBe(true)
  expect(
    glob.minimatch(
      "packages/music-core/session/client.ts",
      "packages/{apnea,pi-apnea}/**/*.ts",
    ),
  ).toBe(false)
})
