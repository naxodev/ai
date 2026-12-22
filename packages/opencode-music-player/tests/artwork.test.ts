import { describe, expect, test } from "bun:test"
import { PNG } from "pngjs"
import {
  downloadCatalogImage,
  imageDimensionsAreSafe,
  pngDimensions,
  readLimitedResponse,
  resolveArtworkDetails,
  runCommandWithTimeout,
  selectCatalogResolution,
  selectCatalogTrack,
  selectArtworkUrl,
} from "../artwork.ts"

describe("artwork catalog matching", () => {
  const target = {
    title: "Jarred",
    artist: "Kiasmos",
    album: "Blurred",
    duration_ms: 335_000,
  }

  test("prefers the exact recording over similarly named mixes", () => {
    expect(
      selectArtworkUrl(target, [
        {
          trackName: "Jarred (Mixed)",
          artistName: "Kiasmos",
          collectionName: "Early Hours",
          trackTimeMillis: 206_000,
          artworkUrl100: "https://example.com/mix/100x100bb.jpg",
        },
        {
          trackName: "Jarred",
          artistName: "Kiasmos",
          collectionName: "Blurred",
          trackTimeMillis: 335_507,
          artworkUrl100: "https://example.com/original/100x100bb.jpg",
        },
      ]),
    ).toBe("https://example.com/original/600x600bb.jpg")
  })

  test("rejects results for another artist", () => {
    expect(
      selectArtworkUrl(target, [
        {
          trackName: "Jarred",
          artistName: "Someone Else",
          collectionName: "Blurred",
          artworkUrl100: "https://example.com/wrong/100x100bb.jpg",
        },
      ]),
    ).toBeNull()
  })

  test("rejects another recording when album and duration disagree", () => {
    expect(
      selectArtworkUrl(target, [
        {
          trackName: "Jarred",
          artistName: "Kiasmos",
          collectionName: "Unrelated compilation",
          trackTimeMillis: 120_000,
          artworkUrl100: "https://example.com/wrong/100x100bb.jpg",
        },
      ]),
    ).toBeNull()
  })

  test("does not erase punctuation that distinguishes catalog titles", () => {
    expect(
      selectArtworkUrl({ ...target, title: "Jarred: Part I" }, [
        {
          trackName: "Jarred Part I",
          artistName: target.artist,
          collectionName: target.album,
          trackTimeMillis: target.duration_ms,
          artworkUrl100: "https://example.com/wrong/100x100bb.jpg",
        },
      ]),
    ).toBeNull()
  })

  test("uses exact title and artist when richer metadata is unavailable", () => {
    const result = {
      trackName: "Song",
      artistName: "Artist",
      collectionName: "Album",
      trackTimeMillis: 180_000,
      artworkUrl100: "https://example.com/wrong/100x100bb.jpg",
    }

    expect(
      selectArtworkUrl(
        { title: "Song", artist: "Artist", album: "", duration_ms: 180_000 },
        [result],
      ),
    ).toBe("https://example.com/wrong/600x600bb.jpg")
    expect(
      selectArtworkUrl(
        { title: "Song", artist: "Artist", album: "Album", duration_ms: 0 },
        [result],
      ),
    ).toBe("https://example.com/wrong/600x600bb.jpg")
    expect(
      selectCatalogTrack(
        { title: "Song", artist: "Artist", album: "", duration_ms: 0 },
        [result],
      )?.trackTimeMillis,
    ).toBe(180_000)
  })

  test("rejects ambiguous and invalid metadata-limited durations", () => {
    const candidate = (duration: number, suffix: string) => ({
      trackName: "Song",
      artistName: "Artist",
      collectionName: suffix,
      trackTimeMillis: duration,
      artworkUrl100: `https://example.com/${suffix}/100x100bb.jpg`,
    })
    const sparse = {
      title: "Song",
      artist: "Artist",
      album: "",
      duration_ms: 0,
    }

    expect(
      selectCatalogTrack(sparse, [
        candidate(180_000, "original"),
        candidate(240_000, "other"),
      ]),
    ).toBeNull()
    expect(
      selectArtworkUrl(sparse, [
        candidate(180_000, "original"),
        candidate(240_000, "other"),
      ]),
    ).toBeNull()
    expect(
      selectCatalogResolution(sparse, [
        candidate(180_000, "original"),
        {
          trackName: "Song",
          artistName: "Artist",
          collectionName: "other",
          trackTimeMillis: 240_000,
        },
      ]),
    ).toEqual({
      artworkUrl: null,
      duration_ms: 0,
    })
    expect(
      selectArtworkUrl(sparse, [
        {
          trackName: "Song",
          artistName: "Artist",
          collectionName: "original",
          artworkUrl100: "https://example.com/original/100x100bb.jpg",
        },
      ]),
    ).toBe("https://example.com/original/600x600bb.jpg")
    expect(
      selectCatalogTrack(sparse, [
        candidate(180_000, "original"),
        candidate(180_500, "compilation"),
      ]),
    ).toBeNull()
    expect(selectCatalogTrack(sparse, [candidate(0, "invalid")])).toBeNull()
    expect(
      selectCatalogTrack(sparse, [candidate(86_400_001, "invalid")]),
    ).toBeNull()
  })

  test("allows provider rounding but rejects recordings over one second apart", () => {
    const result = (duration: number) => ({
      trackName: "Jarred",
      artistName: "Kiasmos",
      collectionName: "Blurred",
      trackTimeMillis: duration,
      artworkUrl100: "https://example.com/cover/100x100bb.jpg",
    })

    expect(
      selectArtworkUrl(target, [result(target.duration_ms + 1_000)]),
    ).not.toBeNull()
    expect(
      selectArtworkUrl(target, [result(target.duration_ms + 1_001)]),
    ).toBeNull()
  })
})

describe("artwork download boundaries", () => {
  const target = {
    title: "Song",
    artist: "Artist",
    album: "Album",
    duration_ms: 0,
  }

  test("returns catalog duration when the accepted result has no cover", async () => {
    const fetcher = async () =>
      Response.json({
        results: [
          {
            trackName: "Song",
            artistName: "Artist",
            collectionName: "Album",
            trackTimeMillis: 180_000,
          },
        ],
      })

    expect(
      await resolveArtworkDetails(
        "cache-id",
        target,
        null,
        "legacy-id",
        fetcher,
      ),
    ).toEqual({
      artwork: null,
      duration_ms: 180_000,
    })
  })

  test("returns catalog duration when downloading its cover fails", async () => {
    let calls = 0
    const fetcher = async () => {
      calls++
      if (calls === 1) {
        return Response.json({
          results: [
            {
              trackName: "Song",
              artistName: "Artist",
              collectionName: "Album",
              trackTimeMillis: 180_000,
              artworkUrl100: "https://is1-ssl.mzstatic.com/image/100x100bb.jpg",
            },
          ],
        })
      }
      return new Response(null, { status: 503 })
    }

    expect(
      await resolveArtworkDetails(
        "cache-id",
        target,
        null,
        "legacy-id",
        fetcher,
      ),
    ).toEqual({
      artwork: null,
      duration_ms: 180_000,
    })
    expect(calls).toBe(4)
  })

  test("forbids redirects so an allowed CDN cannot redirect to another host", async () => {
    let redirect: RequestRedirect | undefined
    const fetcher = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      redirect = init?.redirect
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/private" },
      })
    }

    expect(
      await downloadCatalogImage(
        "https://is1-ssl.mzstatic.com/cover.jpg",
        fetcher,
      ),
    ).toBeNull()
    expect(redirect).toBe("manual")
  })

  test("stops reading once a streamed image exceeds the byte cap", async () => {
    let cancelled = false
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(6))
          controller.enqueue(new Uint8Array(5))
        },
        cancel() {
          cancelled = true
        },
      }),
    )

    expect(await readLimitedResponse(response, 10)).toBeNull()
    expect(cancelled).toBe(true)
  })

  test("enforces the production 3 MB cap without buffering the full download", async () => {
    let cancelled = false
    const fetcher = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(3_000_000))
            controller.enqueue(new Uint8Array(1))
          },
          cancel() {
            cancelled = true
          },
        }),
      )

    expect(
      await downloadCatalogImage(
        "https://is1-ssl.mzstatic.com/cover.jpg",
        fetcher,
      ),
    ).toBeNull()
    expect(cancelled).toBe(true)
  })
})

describe("artwork conversion boundaries", () => {
  test("native geometry reads only safe PNG headers", () => {
    const image = new PNG({ width: 80, height: 40 })
    const png = PNG.sync.write(image)
    expect(pngDimensions(png.toString("base64"))).toEqual({
      width: 80,
      height: 40,
    })
    expect(pngDimensions("not a PNG")).toBeNull()
    expect(pngDimensions(png.subarray(0, 20).toString("base64"))).toBeNull()
    const oversized = Buffer.from(png)
    oversized.writeUInt32BE(4_097, 16)
    expect(pngDimensions(oversized.toString("base64"))).toBeNull()
  })

  async function convertCover(source: "native" | "catalog", bytes: Buffer) {
    const urls: string[] = []
    const target = {
      title: "Song",
      artist: "Artist",
      album: "",
      duration_ms: 1_000,
    }
    const result = await resolveArtworkDetails(
      source,
      target,
      source === "native" ? bytes.toString("base64") : null,
      undefined,
      async (url) => {
        urls.push(String(url))
        return urls.length === 1
          ? Response.json({
              results: [
                {
                  trackName: target.title,
                  artistName: target.artist,
                  trackTimeMillis: target.duration_ms,
                  artworkUrl100: "https://is1-ssl.mzstatic.com/100x100bb.png",
                },
              ],
            })
          : new Response(new Uint8Array(bytes))
      },
    )
    expect(urls).toHaveLength(source === "native" ? 0 : 2)
    if (source === "catalog") expect(urls[1]).toEndWith("/600x600bb.png")
    if (!result.artwork) throw new Error("missing cover")
    const png = Buffer.from(result.artwork.png_base64, "base64")
    expect(png.byteLength).toBeLessThanOrEqual(1_000_000)
    return { image: PNG.sync.read(png), cells: result.artwork.cells }
  }

  test.skipIf(process.platform !== "darwin")(
    "high-density sidebars preserve fine stripes in native and catalog covers",
    async () => {
      // Two-pixel stripes give 319 edges. A 300 px intermediate loses detail
      // even if a later resize brings the PNG back to the right dimensions.
      const source = new PNG({ width: 640, height: 640 })
      for (let offset = 0; offset < source.data.length; offset += 4) {
        const x = (offset / 4) % source.width
        source.data.writeUInt32BE(x % 4 < 2 ? 0x000000ff : 0xffffffff, offset)
      }
      const bytes = PNG.sync.write(source)
      for (const origin of ["native", "catalog"] as const) {
        const { image, cells } = await convertCover(origin, bytes)
        // A 24 × 12 slot with 20 × 38 pixel cells fits a 456 px square.
        expect(image.width).toBeGreaterThanOrEqual(456)
        expect(image.height).toBe(image.width)
        const bright = (x: number) => image.data[x * 4]! >= 128
        let edges = 0
        for (let x = 1; x < image.width; x++) {
          if (bright(x) !== bright(x - 1)) edges++
        }
        expect(edges).toBeGreaterThan(300)
        expect(cells).toHaveLength(12)
        expect(cells[0]).toHaveLength(24)
      }
    },
  )

  test.skipIf(process.platform !== "darwin")(
    "a 16-bit cover that exceeds the PNG budget still gets a bounded native image",
    async () => {
      // A same-size sips conversion can retain all 16 bits per channel.
      const image = new PNG({ width: 480, height: 480 })
      image.data = Buffer.alloc(image.width * image.height * 8)
      let seed = 123
      for (let offset = 0; offset < image.data.length; offset += 4) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        image.data.writeUInt32LE(seed, offset)
      }
      const bytes = PNG.sync.write(image, { bitDepth: 16 })
      expect(bytes.byteLength).toBeGreaterThan(1_000_000)
      const { image: converted } = await convertCover("catalog", bytes)
      expect(converted.width).toBeGreaterThanOrEqual(300)
    },
  )

  test.skipIf(process.platform !== "darwin")(
    "thin native and catalog covers keep at least one pixel on each axis",
    async () => {
      for (const [width, height] of [
        [80, 1],
        [1, 80],
      ] as const) {
        const source = new PNG({ width, height })
        source.data.fill(255)
        const bytes = PNG.sync.write(source)
        for (const origin of ["native", "catalog"] as const) {
          const { image, cells } = await convertCover(origin, bytes)
          expect([image.width, image.height]).toEqual([width, height])
          const rows = cells.length
          const columns = cells[0]!.length
          expect(rows).toBeGreaterThanOrEqual(1)
          expect(columns).toBeGreaterThanOrEqual(1)
        }
      }
    },
  )

  test.skipIf(process.platform !== "darwin")(
    "small native covers keep their pixels and their text fallback keeps the same proportions",
    async () => {
      for (const [width, height] of [
        [80, 40],
        [40, 80],
      ] as const) {
        const source = new PNG({ width, height })
        source.data.fill(255)
        const { image, cells } = await convertCover(
          "native",
          PNG.sync.write(source),
        )
        expect([image.width, image.height]).toEqual([width, height])
        // A half-block cell represents two pixels vertically.
        expect(cells[0]!.length / (cells.length * 2)).toBeCloseTo(
          width / height,
          2,
        )
      }
    },
  )

  test("rejects dimensions that could expand into excessive decoded memory", () => {
    expect(imageDimensionsAreSafe(3_000, 3_000)).toBe(true)
    expect(imageDimensionsAreSafe(4_097, 1)).toBe(false)
    expect(imageDimensionsAreSafe(4_000, 4_000)).toBe(false)
  })

  test("kills an image conversion command after its hard deadline", async () => {
    const result = await runCommandWithTimeout(
      [process.execPath, "-e", "await Bun.sleep(10_000)"],
      100,
    )

    expect(result.timed_out).toBe(true)
  })
})
