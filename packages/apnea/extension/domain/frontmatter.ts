import { createHash } from "node:crypto"
import type { FrontMatter, Verdict } from "./types.ts"

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

export function parseFrontMatter(text: string): FrontMatter | null {
  const m = text.match(FM_RE)
  if (!m) return null
  const raw = m[1] ?? ""
  const body = m[2] ?? ""
  const fields: Record<string, string> = {}
  let duplicateField: string | undefined
  let currentKey: string | null = null
  let currentVal: string[] = []

  const flush = () => {
    if (currentKey) {
      if (Object.hasOwn(fields, currentKey)) duplicateField ??= currentKey
      fields[currentKey] = currentVal
        .join("\n")
        .replace(/^\s*\|\s*\n?/, "")
        .trimEnd()
    }
    currentKey = null
    currentVal = []
  }

  for (const line of raw.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/)
    if (kv) {
      flush()
      currentKey = kv[1]!
      const rest = kv[2] ?? ""
      if (rest === "|" || rest === ">") {
        currentVal = []
      } else {
        currentVal = [rest]
      }
    } else if (
      currentKey &&
      (line.startsWith("  ") || line.startsWith("\t") || line === "")
    ) {
      currentVal.push(line.replace(/^\s{2}/, ""))
    }
  }
  flush()

  return {
    ...(duplicateField ? { duplicateField } : {}),
    status: fields.status,
    phase_count: fields.phase_count,
    verdict: fields.verdict,
    nits: fields.nits,
    rework: fields.rework,
    progress: fields.progress,
    raw,
    body,
  }
}

export function isCompleteArtifact(
  fm: FrontMatter | null,
  opts: { requireVerdict?: boolean } = {},
): boolean {
  if (!fm || fm.status !== "done" || !fm.body.trim()) return false
  if (opts.requireVerdict) {
    return fm.verdict === "APPROVED" || fm.verdict === "CHANGES_REQUIRED"
  }
  return true
}

export function asVerdict(v: string | undefined): Verdict | null {
  if (v === "APPROVED" || v === "CHANGES_REQUIRED") return v
  return null
}

/** A review is specific to both the bytes and the phase/round path. */
export function artifactFingerprint(path: string, text: string): string {
  return createHash("sha256")
    .update(path)
    .update("\0")
    .update(text)
    .digest("hex")
}
