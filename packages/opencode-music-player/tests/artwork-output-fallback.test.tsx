/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { Show, createSignal } from "solid-js"
import { testRender, useRenderer } from "@opentui/solid"
import type { Plugin } from "@opencode/plugin/tui"
import { AlbumArtwork, imageIdForArtwork } from "../artwork.tsx"

const artwork = {
  id: "fallback-cover",
  png_base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  accent: "#7aa2f7",
  cells: [[{ upper: "#7aa2f7", lower: "#1a1b26" }]],
}

for (const [description, writeOut] of [
  ["is unavailable", undefined],
  [
    "throws",
    () => {
      throw new Error("output failed")
    },
  ],
] as const) {
  test(`native artwork text fallback remains visible when the output hook ${description}`, async () => {
    const app = await testRender(
      () => {
        const renderer = useRenderer()
        const contextRenderer = new Proxy(renderer, {
          get(target, property) {
            if (property === "capabilities") return { kitty_graphics: true }
            if (property === "resolution") return { width: 400, height: 400 }
            if (property === "nativeSession") return undefined
            if (property === "writeOut") return writeOut
            const value: unknown = Reflect.get(target, property)
            return typeof value === "function" ? value.bind(target) : value
          },
        })
        return (
          <AlbumArtwork
            context={{ renderer: contextRenderer } as Plugin.Context}
            artwork={artwork}
          />
        )
      },
      { width: 40, height: 20 },
    )

    try {
      await app.renderOnce()
      await Bun.sleep(50)
      await app.renderOnce()
      expect(app.captureCharFrame()).toContain("▀")
    } finally {
      app.renderer.destroy()
    }
  })
}

test("a host with only a native session keeps text visible until it accepts the complete PNG", async () => {
  const writes: string[] = []
  let ready = false
  const rejected: Uint8Array[] = []
  let refresh: (png: string) => void = () => {}
  const otherPng =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const app = await testRender(
    () => {
      const renderer = useRenderer()
      const [cover, setCover] = createSignal(artwork)
      refresh = (png) => setCover({ ...artwork, png_base64: png })
      const nativeSession = {
        write(bytes: Uint8Array) {
          const command = new TextDecoder().decode(bytes)
          writes.push(command)
          if (!ready && command.includes("a=T,")) rejected.push(bytes)
          return !command.includes("a=T,") || ready
        },
      }
      const contextRenderer = new Proxy(renderer, {
        get(target, property) {
          if (property === "capabilities") return { kitty_graphics: true }
          if (property === "resolution") return { width: 800, height: 760 }
          if (property === "writeOut") return undefined
          if (property === "nativeSession") return nativeSession
          const value: unknown = Reflect.get(target, property)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
      return (
        <AlbumArtwork
          context={{ renderer: contextRenderer } as Plugin.Context}
          artwork={cover()}
        />
      )
    },
    { width: 40, height: 20 },
  )
  try {
    await app.renderOnce()
    expect(app.captureCharFrame()).toContain("▀")
    expect(writes.some((command) => command.includes("a=T,"))).toBe(true)
    await app.renderOnce()
    await app.renderOnce()
    expect(rejected.length).toBeGreaterThan(1)
    // A blocked renderer may reject a 512 KiB PNG on every waveform frame.
    expect(new Set(rejected).size).toBe(1)
    writes.length = 0
    refresh(otherPng)
    ready = true
    await app.renderOnce()
    await app.waitForFrame((frame) => !frame.includes("▀"))
    const command = writes.find((value) => value.includes("a=T,"))
    expect(command).toContain(",r=12,")
    expect(command).toContain(otherPng)
    writes.length = 0
    refresh(artwork.png_base64)
    await app.renderOnce()
    expect(writes.find((value) => value.includes("a=T,"))).toContain(
      artwork.png_base64,
    )
  } finally {
    app.renderer.destroy()
  }
})

for (const replacement of [false, true])
  test(`a full queue during unmount retries deletion only for the current owner (replacement=${replacement})`, async () => {
    let visible: (show: boolean) => void = () => {}
    let removing = false
    let displayed = false
    const firstDelete = Promise.withResolvers<void>()
    const acceptedDelete = Promise.withResolvers<void>()
    let deletes = 0
    let accepted = 0
    const app = await testRender(
      () => {
        const renderer = useRenderer()
        const [shown, setShown] = createSignal(true)
        visible = setShown
        const nativeSession = {
          write(bytes: Uint8Array) {
            const command = new TextDecoder().decode(bytes)
            if (command.includes("a=T,")) displayed = true
            if (
              removing &&
              command.includes(`a=d,d=I,i=${imageIdForArtwork(artwork.id)},`)
            ) {
              deletes++
              if (deletes === 1) {
                firstDelete.resolve()
                if (replacement) queueMicrotask(() => visible(true))
                return false
              }
              if (deletes < 8) return false
              accepted++
              acceptedDelete.resolve()
            }
            return true
          },
        }
        const proxy = new Proxy(renderer, {
          get(target, property) {
            if (property === "capabilities") return { kitty_graphics: true }
            if (property === "resolution") return { width: 800, height: 760 }
            if (property === "writeOut") return undefined
            if (property === "nativeSession") return nativeSession
            const value: unknown = Reflect.get(target, property)
            return typeof value === "function" ? value.bind(target) : value
          },
        })
        return (
          <Show when={shown()}>
            <AlbumArtwork
              context={{ renderer: proxy } as Plugin.Context}
              artwork={artwork}
            />
          </Show>
        )
      },
      { width: 40, height: 20 },
    )
    try {
      await app.waitFor(() => displayed)
      removing = true
      visible(false)
      await firstDelete.promise
      if (replacement) await Bun.sleep(100)
      else await acceptedDelete.promise
      expect(accepted).toBe(replacement ? 0 : 1)
      expect(deletes).toBe(replacement ? 1 : 8)
    } finally {
      app.renderer.destroy()
    }
  })
