export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "run"
  )
}

// Keep Git's namespace and component rules without losing existing Unicode refs.
export const apneaBranchPattern =
  /^refs\/heads\/apnea\/(?![.\/])(?![\s\S]*(?:\.\.|@\{|\.lock(?:\/|$)|\/[.\/]|[.\/]$))[^\\\u0000-\u0020\u007f~^:?*\[]+$/
