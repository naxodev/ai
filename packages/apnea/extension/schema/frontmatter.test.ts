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

for (const source of [
  "docs/protocol/overview.md",
  "schemas/artifact-frontmatter.md",
]) {
  test(`the first complete review example in ${source} is a usable approval`, () => {
    const text = readFileSync(
      new URL("../../" + source, import.meta.url),
      "utf8",
    )
    const approval = [...text.matchAll(/```yaml\n([\s\S]*?)\n```/g)].find(
      ([, body]) => body?.includes("verdict:"),
    )?.[1]
    const result = validateArtifactCompletion(
      "code_review",
      parseFrontMatter(approval ?? ""),
    )
    expect(Result.isSuccess(result) && result.success?.next).toBe("committing")
  })
}

for (const kind of ["plan_review", "code_review"] as const) {
  test(`${kind} refuses a second verdict overriding a requested revision`, () => {
    const fm = parseFrontMatter(
      "---\nstatus: done\nverdict: CHANGES_REQUIRED\nverdict: APPROVED\n---\nUnresolved findings.",
    )
    const result = validateArtifactCompletion(kind, fm)
    if (Result.isSuccess(result))
      throw new Error("a contradictory approval was accepted")
    expect(result.failure.message).toContain("verdict")
  })
}
