import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PNG } from "pngjs"
import type { Artwork } from "./types.ts"
import {
  acquireCatalogArtwork,
  MAX_ARTWORK_BYTES,
  selectCatalogResolution,
  type CatalogTarget as TrackIdentity,
  type ArtworkFetcher as Fetcher,
} from "@naxodev/music-core"
export {
  selectCatalogResolution,
  selectCatalogTrack,
  readLimitedResponse,
  downloadCatalogImage,
  type CatalogTrack,
} from "@naxodev/music-core"

const MAX_CONVERTED_PNG_BYTES = 1_000_000
// 24 columns at 20 px per cell. Even uncompressed 8-bit RGBA fits the PNG budget.
const MAX_NATIVE_EDGE = 480
const SMALL_NATIVE_EDGE = 300
const CATALOG_EDGE = 600
const MAX_IMAGE_DIMENSION = 4_096
const MAX_IMAGE_PIXELS = 12_000_000
const CONVERSION_TIMEOUT_MS = 3_000

export function selectArtworkUrl(
  target: TrackIdentity,
  results: import("@naxodev/music-core").CatalogTrack[],
): string | null {
  return selectCatalogResolution(target, results, CATALOG_EDGE).artworkUrl
}

export function imageDimensionsAreSafe(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width > 0 &&
    height > 0 &&
    width <= MAX_IMAGE_DIMENSION &&
    height <= MAX_IMAGE_DIMENSION &&
    width * height <= MAX_IMAGE_PIXELS
  )
}

/** Read bounded PNG dimensions without decoding pixel data in the render loop. */
export function pngDimensions(
  base64: string,
): { width: number; height: number } | null {
  const header = Buffer.from(base64.slice(0, 44), "base64")
  if (
    header.length < 24 ||
    header.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
    header.readUInt32BE(8) !== 13 ||
    header.toString("ascii", 12, 16) !== "IHDR"
  )
    return null
  const width = header.readUInt32BE(16)
  const height = header.readUInt32BE(20)
  return imageDimensionsAreSafe(width, height) ? { width, height } : null
}

export async function runCommandWithTimeout(
  command: string[],
  timeoutMs: number,
): Promise<{ code: number; out: string; timed_out: boolean }> {
  const proc = Bun.spawn(command, { stdout: "pipe", stderr: "ignore" })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill(9)
  }, timeoutMs)
  try {
    const [out, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ])
    return { code, out, timed_out: timedOut }
  } finally {
    clearTimeout(timer)
  }
}

function dimensionsFromSips(
  output: string,
): { width: number; height: number } | null {
  const width = Number(output.match(/pixelWidth:\s*(\d+)/)?.[1])
  const height = Number(output.match(/pixelHeight:\s*(\d+)/)?.[1])
  return imageDimensionsAreSafe(width, height) ? { width, height } : null
}

async function fitPng(
  bytes: Uint8Array,
  kind: "native" | "thumbnail",
): Promise<Uint8Array | null> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARTWORK_BYTES)
    return null
  const dir = await mkdtemp(join(tmpdir(), "opencode-music-art-"))
  const input = join(dir, "input")
  try {
    await Bun.write(input, bytes)
    const inspected = await runCommandWithTimeout(
      ["sips", "-g", "pixelWidth", "-g", "pixelHeight", input],
      CONVERSION_TIMEOUT_MS,
    )
    const dimensions = dimensionsFromSips(inspected.out)
    if (inspected.timed_out || inspected.code !== 0 || !dimensions) {
      return null
    }

    const edge = Math.max(dimensions.width, dimensions.height)
    const target = kind === "thumbnail" ? 24 : Math.min(edge, MAX_NATIVE_EDGE)
    // A 16-bit PNG can exceed the byte budget. Retry once at the old size.
    const sizes =
      target > SMALL_NATIVE_EDGE ? [target, SMALL_NATIVE_EDGE] : [target]
    for (const size of sizes) {
      const output = join(dir, `art-${size}.png`)
      const scale = size / edge
      const width = Math.max(1, Math.round(dimensions.width * scale))
      const height = Math.max(1, Math.round(dimensions.height * scale))

      const converted = await runCommandWithTimeout(
        [
          "sips",
          "-z",
          String(height),
          String(width),
          "-s",
          "format",
          "png",
          input,
          "--out",
          output,
        ],
        CONVERSION_TIMEOUT_MS,
      )
      if (converted.timed_out || converted.code !== 0) return null
      const file = Bun.file(output)
      if (file.size === 0) return null
      if (file.size <= MAX_CONVERTED_PNG_BYTES)
        return new Uint8Array(await file.arrayBuffer())
    }
    return null
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const hex = (r: number, g: number, b: number) =>
  `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`

function presentation(pngBytes: Uint8Array): Pick<Artwork, "cells" | "accent"> {
  const image = PNG.sync.read(Buffer.from(pngBytes))
  const cells: Artwork["cells"] = []
  let accent = "#7aa2f7"
  let accentScore = -1

  for (let y = 0; y < image.height; y += 2) {
    const row: Artwork["cells"][number] = []
    for (let x = 0; x < image.width; x++) {
      const colors = [y, Math.min(y + 1, image.height - 1)].map((py) => {
        const offset = (py * image.width + x) * 4
        const r = image.data[offset] ?? 0
        const g = image.data[offset + 1] ?? 0
        const b = image.data[offset + 2] ?? 0
        const max = Math.max(r, g, b) / 255
        const min = Math.min(r, g, b) / 255
        const light = (max + min) / 2
        const score = (max - min) * (1 - Math.abs(light - 0.5) * 2)
        if (score > accentScore) {
          accentScore = score
          accent = hex(r, g, b)
        }
        return hex(r, g, b)
      })
      row.push({ upper: colors[0]!, lower: colors[1]! })
    }
    cells.push(row)
  }
  return { cells, accent }
}

export type ArtworkResolution = {
  artwork: Artwork | null
  duration_ms: number
}

async function prepareArtwork(
  id: string,
  legacyId: string,
  bytes: Uint8Array,
): Promise<Artwork | null> {
  const png = await fitPng(bytes, "native")
  if (!png) return null
  const thumbnail = await fitPng(png, "thumbnail")
  if (!thumbnail) return null
  return {
    id,
    legacy_id: legacyId,
    png_base64: Buffer.from(png).toString("base64"),
    ...presentation(thumbnail),
  }
}

export async function resolveArtworkDetails(
  id: string,
  target: TrackIdentity,
  nativeBase64: string | null,
  legacyId = id,
  fetcher: Fetcher | null = fetch,
  signal?: AbortSignal,
): Promise<ArtworkResolution> {
  if (signal?.aborted) return { artwork: null, duration_ms: target.duration_ms }
  const maxBase64Length = Math.ceil(MAX_ARTWORK_BYTES / 3) * 4
  if (nativeBase64 && nativeBase64.length <= maxBase64Length) {
    try {
      const artwork = await prepareArtwork(
        id,
        legacyId,
        Buffer.from(nativeBase64, "base64"),
      )
      if (artwork) return { artwork, duration_ms: target.duration_ms }
    } catch {
      // Try the catalog when an app publishes unsupported artwork data.
    }
  }

  if (!fetcher) return { artwork: null, duration_ms: target.duration_ms }
  const catalog = await acquireCatalogArtwork(target, {
    fetch: fetcher,
    signal,
    size: CATALOG_EDGE,
  })
  if (catalog.kind !== "available" || !catalog.bytes || signal?.aborted)
    return {
      artwork: null,
      duration_ms: catalog.duration_ms ?? target.duration_ms,
    }

  try {
    return {
      artwork: await prepareArtwork(id, legacyId, catalog.bytes),
      duration_ms: catalog.duration_ms,
    }
  } catch {
    return { artwork: null, duration_ms: catalog.duration_ms }
  }
}

export async function resolveArtwork(
  id: string,
  target: TrackIdentity,
  nativeBase64: string | null,
): Promise<Artwork | null> {
  return (await resolveArtworkDetails(id, target, nativeBase64)).artwork
}
