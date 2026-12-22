import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Result } from "effect"
import { parseFrontMatter } from "../domain/frontmatter.ts"
import { validateArtifactCompletion } from "./frontmatter.ts"

test("copying a reviewer example verbatim advances the run to the intended owner", () => {
  const brief = readFileSync(
    new URL("../../briefs/reviewer.md", import.meta.url),
    "utf8",
  )
  const samples = [...brief.matchAll(/```yaml\n([\s\S]*?)\n```/g)]
  const transitions = samples.map(([, text]) => {
    const fm = parseFrontMatter(text ?? "")
    const result = validateArtifactCompletion("code_review", fm)
    return Result.isSuccess(result)
      ? result.success?.next
      : result.failure.message
  })
  expect(transitions).toEqual(["committing", "coding", "phase_packaging"])
})

test("a header alone must not hand an empty plan to the reviewer", () => {
  const fm = parseFrontMatter("---\nstatus: done\n---\n  \n")
  const result = validateArtifactCompletion("plan", fm)
  expect(Result.isSuccess(result) && result.success === null).toBe(true)
})

test("a completed review with an invalid verdict identifies the field and artifact", () => {
  const fm = parseFrontMatter(
    "---\nstatus: done\nverdict: APPROVED # or CHANGES_REQUIRED\n---\nFindings",
  )
  const result = validateArtifactCompletion("plan_review", fm, "review.md")
  if (Result.isSuccess(result))
    throw new Error("Malformed review would stall until timeout")
  expect(result.failure.artifact).toBe("review.md")
  expect(result.failure.message).toContain("verdict")
})
