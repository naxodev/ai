export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "run"
  )
}

// Keep branch creation and crash recovery on the same portable subset of Git refs.
export const apneaBranchPattern =
  /^refs\/heads\/apnea\/(?!.*\.\.)(?!.*\.lock(?:\/|$))(?!.*\.$)[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/
