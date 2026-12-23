import type { CliRenderer } from "@opentui/core"

const APC = "\x1b_G"
const ST = "\x1b\\"
const CHUNK_SIZE = 4096

function scalingDimensions(width: number, height: number): string {
  return [width > 0 ? `c=${width}` : "", height > 0 ? `r=${height}` : ""]
    .filter(Boolean)
    .join(",")
}

export function tmuxPassthrough(data: string): string {
  return `\x1bPtmux;${data.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`
}

export function kittyTransmitPng(pngBase64: string, imageId: number): string[] {
  const chunks: string[] = []
  for (let offset = 0; offset < pngBase64.length; offset += CHUNK_SIZE) {
    const chunk = pngBase64.slice(offset, offset + CHUNK_SIZE)
    const more = offset + CHUNK_SIZE < pngBase64.length ? 1 : 0
    const control =
      offset === 0 ? `a=t,f=100,i=${imageId},q=2,m=${more}` : `m=${more}`
    chunks.push(`${APC}${control};${chunk}${ST}`)
  }
  return chunks
}

export function kittyDisplayPng(
  pngBase64: string,
  imageId: number,
  x: number,
  y: number,
  width: number,
  height: number,
): string[] {
  const chunks = kittyTransmitPng(pngBase64, imageId)
  return chunks.map((command, index) => {
    let next = command
    if (index === 0) {
      next = next.replace(
        `${APC}a=t,f=100,i=${imageId},q=2,`,
        `\x1b7\x1b[${y + 1};${x + 1}H${APC}a=T,f=100,i=${imageId},p=${imageId},q=2,C=1,${scalingDimensions(width, height)},z=1,`,
      )
    }
    return index === chunks.length - 1 ? `${next}\x1b8` : next
  })
}

export function kittyPlace(
  imageId: number,
  placementId: number,
  x: number,
  y: number,
  width: number,
  height: number,
): string {
  return `\x1b7\x1b[${y + 1};${x + 1}H${APC}a=p,i=${imageId},p=${placementId},q=2,${scalingDimensions(width, height)},z=1;${ST}\x1b8`
}

export function kittyDelete(imageId: number): string {
  return `${APC}a=d,d=I,i=${imageId},q=2;${ST}`
}

export function kittyDeletePlacement(imageId: number): string {
  return `${APC}a=d,d=i,i=${imageId},q=2;${ST}`
}

export function kittyImageId(key: string): number {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0 || 1
}

type SerializedRendererWriter = {
  writeOut?: (chunk: string) => unknown
  nativeSession?: { write?: (bytes: Uint8Array) => boolean }
}

/** Queue the complete transaction with the renderer so frames cannot split it. */
export function writeGraphics(
  renderer: CliRenderer,
  data: string | readonly string[],
): boolean {
  return prepareGraphics(renderer, data)()
}

/** Retain the serialized bytes only while a renderer is rejecting the transaction. */
export function prepareGraphics(
  renderer: CliRenderer,
  data: string | readonly string[],
): () => boolean {
  // SAFETY: OpenTUI exposes different private queues across host versions.
  const target = renderer as unknown as SerializedRendererWriter
  const commands = typeof data === "string" ? [data] : data
  const output = (value: string) =>
    process.env.TMUX && !process.env.HERDR_ENV ? tmuxPassthrough(value) : value

  const transaction = commands.map(output).join("")
  let bytes: Buffer | undefined
  return () => {
    try {
      if (typeof target.writeOut === "function") {
        // The legacy stream can signal backpressure after accepting the bytes.
        target.writeOut(transaction)
        return true
      }
      // OpenCode 2.6.7 rejects a full queue before accepting any bytes.
      // Leave the fallback visible and retry on the next frame.
      return (
        target.nativeSession?.write?.((bytes ??= Buffer.from(transaction))) ===
        true
      )
    } catch {
      return false
    }
  }
}
