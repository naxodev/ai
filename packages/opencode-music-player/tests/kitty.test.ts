import { describe, expect, test } from "bun:test"
import {
  kittyDelete,
  kittyDeletePlacement,
  kittyDisplayPng,
  kittyPlace,
  kittyTransmitPng,
  tmuxPassthrough,
  writeGraphics,
} from "../kitty-graphics.ts"

function withEnv(
  patch: { TMUX?: string | undefined; HERDR_ENV?: string | undefined },
  run: () => void,
) {
  const previous = {
    TMUX: process.env.TMUX,
    HERDR_ENV: process.env.HERDR_ENV,
  }
  try {
    if (patch.TMUX === undefined) delete process.env.TMUX
    else process.env.TMUX = patch.TMUX
    if (patch.HERDR_ENV === undefined) delete process.env.HERDR_ENV
    else process.env.HERDR_ENV = patch.HERDR_ENV
    run()
  } finally {
    if (previous.TMUX === undefined) delete process.env.TMUX
    else process.env.TMUX = previous.TMUX
    if (previous.HERDR_ENV === undefined) delete process.env.HERDR_ENV
    else process.env.HERDR_ENV = previous.HERDR_ENV
  }
}

function fakeRenderer(result: unknown = true) {
  const writes: string[] = []
  const renderer = {
    writeOut(data: string) {
      writes.push(data)
      return result
    },
  }
  return { writes, renderer }
}

describe("Kitty graphics commands", () => {
  test("chunks artwork without exceeding the protocol payload limit", () => {
    const commands = kittyTransmitPng("A".repeat(9_000), 42)

    expect(commands).toHaveLength(3)
    expect(commands[0]).toStartWith("\x1b_Ga=t,f=100,i=42,q=2,m=1;")
    expect(commands[1]).toStartWith("\x1b_Gm=1;")
    expect(commands[2]).toStartWith("\x1b_Gm=0;")
    for (const command of commands) {
      expect(
        command.slice(command.indexOf(";") + 1, -2).length,
      ).toBeLessThanOrEqual(4096)
    }
  })

  test("places artwork at one-based terminal coordinates", () => {
    expect(kittyPlace(42, 7, 3, 5, 24, 12)).toContain(
      "\x1b[6;4H\x1b_Ga=p,i=42,p=7,q=2,c=24,r=12,z=1;",
    )
  })

  test("atomically displays the first PNG at its reserved cells", () => {
    const commands = kittyDisplayPng("AAAA", 42, 3, 5, 24, 12)

    expect(commands).toEqual([
      "\x1b7\x1b[6;4H\x1b_Ga=T,f=100,i=42,p=42,q=2,C=1,c=24,r=12,z=1,m=0;AAAA\x1b\\\x1b8",
    ])
  })

  test("transmission and replacement placements omit the unconstrained scaling axis", () => {
    for (const [width, height, axis, omitted] of [
      [24, 0, "c=24", "r="],
      [0, 12, "r=12", "c="],
    ] as const) {
      for (const command of [
        kittyDisplayPng("AAAA", 42, 0, 3, width, height)[0]!,
        kittyPlace(42, 42, 0, 3, width, height),
      ]) {
        expect(command).toContain(axis)
        expect(command).not.toContain(omitted)
      }
    }
  })

  // Resize cleanup uses placement delete (d=i); full teardown uses image delete (d=I).
  test("deletes image data during cleanup", () => {
    expect(kittyDelete(42)).toBe("\x1b_Ga=d,d=I,i=42,q=2;\x1b\\")
  })

  test("deletes only the old placement during resize", () => {
    expect(kittyDeletePlacement(42)).toBe("\x1b_Ga=d,d=i,i=42,q=2;\x1b\\")
  })

  test("queues a complete graphics transaction through OpenTUI", () => {
    withEnv({ TMUX: undefined, HERDR_ENV: undefined }, () => {
      const { writes, renderer } = fakeRenderer()
      const commands = kittyDisplayPng("A".repeat(5_000), 42, 3, 5, 24, 12)

      expect(writeGraphics(renderer as never, commands)).toBe(true)
      expect(writes).toEqual([commands.join("")])
    })
  })

  test("hosts without writeOut queue all PNG chunks as a single native session write", () => {
    withEnv({ TMUX: undefined, HERDR_ENV: undefined }, () => {
      const commands = kittyDisplayPng("A".repeat(5_000), 42, 3, 5, 0, 12)
      const writes: Uint8Array[] = []
      const nativeSession = {
        write(data: Uint8Array) {
          writes.push(data)
          return true
        },
      }

      expect(writeGraphics({ nativeSession } as never, commands)).toBe(true)
      expect(writes).toHaveLength(1)
      expect(new TextDecoder().decode(writes[0])).toBe(commands.join(""))
    })
  })

  test("a full native queue must not hide the fallback or commit a missing placement", () => {
    const renderer = { nativeSession: { write: () => false } }
    expect(writeGraphics(renderer as never, "graphics")).toBe(false)
  })

  test("accepts a queued transaction when the host reports stream backpressure", () => {
    const { writes, renderer } = fakeRenderer(false)

    expect(writeGraphics(renderer as never, "graphics")).toBe(true)
    expect(writes).toEqual(["graphics"])
  })

  test("fails closed when the serialized host hook is unavailable or throws", () => {
    expect(writeGraphics({} as never, "graphics")).toBe(false)
    expect(
      writeGraphics(
        {
          writeOut() {
            throw new Error("output failed")
          },
        } as never,
        "graphics",
      ),
    ).toBe(false)
  })

  test("wraps graphics for tmux without Herdr", () => {
    withEnv({ TMUX: "1", HERDR_ENV: undefined }, () => {
      const { writes, renderer } = fakeRenderer()
      expect(writeGraphics(renderer as never, "graphics")).toBe(true)
      expect(writes).toEqual([tmuxPassthrough("graphics")])
    })
  })

  test("does not wrap graphics under Herdr even when TMUX is set", () => {
    withEnv({ TMUX: "1", HERDR_ENV: "1" }, () => {
      const { writes, renderer } = fakeRenderer()
      expect(writeGraphics(renderer as never, "graphics")).toBe(true)
      expect(writes).toEqual(["graphics"])
    })
  })

  test("wraps graphics for tmux and doubles nested escapes", () => {
    expect(tmuxPassthrough("\x1b_Ga=p;\x1b\\")).toBe(
      "\x1bPtmux;\x1b\x1b_Ga=p;\x1b\x1b\\\x1b\\",
    )
  })
})
