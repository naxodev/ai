import { afterEach, expect, test } from "bun:test"
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { ToolResult } from "../result.ts"

const cli = resolve(import.meta.dir, "../../dist/cli.js")
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

const done = "---\nstatus: done\n---\n"
const approved = "---\nstatus: done\nverdict: APPROVED\n---\nApproved.\n"
const pkg = (check = "test -f greeting.txt") =>
  done + "## Verify commands\n\n~~~sh\n" + check + "\n~~~\n"

// Use a separate home and no Herdr environment. Every call is a new CLI
// process, so a successful retry must use only persisted state.
function fixture(backend: "git" | "jj" = "git") {
  const home = mkdtempSync(join(tmpdir(), "apnea-fixture-"))
  roots.push(home)
  const cwd = join(home, "repo")
  mkdirSync(cwd)
  mkdirSync(join(home, ".config/apnea"), { recursive: true })
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    XDG_CONFIG_HOME: join(home, ".config"),
    JJ_USER: "Example",
    JJ_EMAIL: "test@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    LC_ALL: "C",
    NO_COLOR: "1",
  }
  const config = {
    profiles: { manual: { cmd_interactive: ["false"] } },
    roles: {
      planner: { profile: "manual" },
      reviewer: { profile: "manual" },
      coder: { profile: "manual" },
    },
  }
  writeFileSync(join(home, ".config/apnea/config.json"), JSON.stringify(config))
  const run = (args: string[]) =>
    Bun.spawnSync(args, {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    })
  const vcs = (...args: string[]) => {
    const r = run([backend, ...args])
    expect(r.exitCode, r.stderr.toString()).toBe(0)
    return r.stdout.toString().trim()
  }
  if (backend === "git") {
    vcs("init", "-q")
    vcs("config", "user.useConfigOnly", "true")
    vcs(
      "-c",
      "user.name=Example",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    )
  } else vcs("git", "init")
  const identify = () => {
    vcs("config", "user.name", "Example")
    vcs("config", "user.email", "test@example.invalid")
  }
  const write = (path: string, text: string) =>
    writeFileSync(join(cwd, path), text)
  const read = (path: string) => readFileSync(join(cwd, path), "utf8")
  const call = (...args: string[]) => {
    const r = run([process.execPath, cli, ...args, "--json"])
    const raw = r.stdout.toString() || r.stderr.toString()
    return JSON.parse(raw) as ToolResult
  }
  const ok = (...args: string[]) => {
    const result = call(...args)
    if (!result.ok) throw new Error(args.join(" ") + ": " + result.error)
    return result
  }
  const dispatch = (kind: string) => String(ok("dispatch", kind).data?.artifact)
  const complete = (kind: string, content: string) => {
    const file = dispatch(kind)
    write(file, content)
    ok("wait")
    return file
  }
  const phase = (check?: string) => {
    complete("plan", done + "Add a greeting.")
    complete("plan_review", approved)
    const packageFile = complete("phase_package", pkg(check))
    const result = dispatch("code")
    write("greeting.txt", "hello\n")
    write(result, done + "Wrote the greeting.")
    ok("wait")
    const review = complete("code_review", approved)
    return { packageFile, review }
  }
  return { call, ok, phase, complete, write, read, vcs, identify, dispatch }
}

test("a nested Git slug survives an interrupted commit without a second commit", () => {
  const f = fixture()
  f.ok("start", "Add greeting", "--slug=hello/docs")
  f.phase()
  expect(f.call("commit", "--done")).toMatchObject({
    ok: false,
    error: expect.stringContaining("commit-tree"),
  })
  f.identify()
  expect(f.ok("status").data?.state).toMatchObject({ step: "committing" })
  f.ok("commit")
  expect(f.vcs("rev-list", "--count", "HEAD")).toBe("2")
  expect(f.vcs("branch", "--show-current")).toBe("apnea/hello/docs")
}, 20_000)

test("coding cannot begin with ambiguous checks and the reviewer sees every selected command", () => {
  const f = fixture()
  f.identify()
  f.ok("start", "Verify two checks")
  f.complete("plan", done + "Test both checks")
  f.complete("plan_review", approved)
  const file = f.dispatch("phase_package")
  const checks = "~~~sh\nfalse\n~~~\n\n~~~bash\ntest -f greeting.txt\n~~~\n"
  for (const section of [
    "## Verification\n" + checks,
    "## Verify commands\n" + checks + "## Verify commands\n" + checks,
  ]) {
    f.write(file, done + section)
    expect(f.call("wait")).toMatchObject({
      ok: false,
      error: expect.stringContaining("## Verify commands"),
    })
  }
  f.write(
    file,
    done + "## Setup\n~~~sh\necho example\n~~~\n## Verify commands\n" + checks,
  )
  f.ok("wait")
  f.complete("code", done + "Wrote greeting.")
  const review = f.ok("dispatch", "code_review")
  const task = f.read(String(review.data?.task))
  expect(task).toContain("false")
  expect(task).toContain("test -f greeting.txt")
  expect(task).not.toContain("echo example")
  f.write(String(review.data?.artifact), approved)
  f.ok("wait")
  expect(f.call("commit")).toMatchObject({
    ok: false,
    error: expect.stringContaining("verify commands failed"),
  })
  expect(f.vcs("rev-list", "--count", "HEAD")).toBe("1")
}, 30_000)

for (const backend of ["git", "jj"] as const) {
  test.skipIf(backend === "jj" && !Bun.which("jj"))(
    `${backend} refuses unreviewed changes before and during verification then accepts a fresh review`,
    () => {
      const f = fixture(backend)
      if (backend === "git") f.identify()
      f.ok("start", "Approve only the reviewed change")
      const { packageFile, review } = f.phase("printf ran > .apnea/ran")
      const checkRefusal = () => {
        expect(f.call("commit")).toMatchObject({
          ok: false,
          error: expect.stringContaining("review"),
        })
        expect(f.ok("status").data?.state).toMatchObject({
          step: "code_review",
          pending_commit: null,
        })
      }
      f.write("late.txt", "not reviewed")
      checkRefusal()
      expect(() => f.read(".apnea/ran")).toThrow()
      f.complete("code_review", approved)
      f.write(review, approved + "Unreviewed verdict edit.")
      checkRefusal()
      f.complete("code_review", approved)
      f.write(packageFile, pkg("printf changed > greeting.txt"))
      checkRefusal()
      expect(f.read("greeting.txt")).toBe("hello\n")
      f.complete("code_review", approved)
      checkRefusal()
      expect(f.read("greeting.txt")).toBe("changed")
      f.write(packageFile, pkg())
      f.complete("code_review", approved)
      f.ok("commit", "--done")
      expect(f.ok("status").data?.state).toMatchObject({
        step: "finishing",
        pending_commit: null,
      })
      if (backend === "git")
        expect(f.vcs("rev-list", "--count", "HEAD")).toBe("2")
      else
        expect(f.vcs("file", "list", "-r", "@-")).toBe("greeting.txt\nlate.txt")
    },
    60_000,
  )
}

test("one recommendation drives two phases through both rework paths and a restart", () => {
  const f = fixture()
  f.identify()
  let action = f.ok("start", "Deliver two phases")
  const step = (expected: string, body: string) => {
    expect(action.legal_next).toEqual(["dispatch_role"])
    expect(action.data?.next_args).toEqual({ kind: expected })
    const sent = f.ok(
      "dispatch",
      String((action.data?.next_args as { kind: string }).kind),
    )
    expect(sent.legal_next).toEqual(["workflow_wait"])
    const path = String(sent.data?.artifact)
    f.write(path, body)
    if (expected === "plan") {
      expect(f.ok("status").legal_next).toEqual(["workflow_wait"])
      expect(f.ok("resume").legal_next).toEqual(["workflow_wait"])
    }
    action = f.ok("wait")
  }
  step("plan", done + "Deliver two phases.")
  step("plan_review", approved)
  for (const phase of [1, 2]) {
    step("phase_package", pkg())
    f.write("greeting.txt", "revision " + phase)
    step("code", done + "New greeting.")
    const rework = phase === 1 ? "phase_package" : "code"
    step(
      "code_review",
      "---\nstatus: done\nverdict: CHANGES_REQUIRED\nrework: " +
        rework +
        "\n---\nFix the example.",
    )
    if (rework === "phase_package") step("phase_package", pkg())
    step("code", done + "Fixed it.")
    step("code_review", approved)
    expect(action.legal_next).toEqual(["workflow_commit_phase"])
    action = f.ok("commit", ...(phase === 2 ? ["--done"] : []))
  }
  step("pr_description", done + "Delivered both phases.")
  expect(action.legal_next).toBeUndefined()
}, 60_000)

test("finish keeps phase evidence, requires worker confirmation and leaves the next run independent", () => {
  const f = fixture()
  f.identify()
  f.ok("start", "Same goal")
  expect(f.call("finish")).toMatchObject({
    ok: false,
    error: expect.stringContaining("done"),
  })
  f.phase()
  const log = f.ok("commit", "--done").data?.verify_log
  const commit = f.vcs("rev-parse", "HEAD")
  const pr = f.complete("pr_description", done + "Delivered greeting.")
  const preview = f.ok("finish")
  const token = "--confirm=" + preview.data?.confirmation
  expect(f.call("abandon", token, "--stopped-work").ok).toBe(false)
  expect(f.call("finish", token)).toMatchObject({
    ok: false,
    error: expect.stringContaining("--stopped-work"),
  })
  expect(f.call("finish", "--confirm=wrong", "--stopped-work").ok).toBe(false)
  expect(f.ok("history").data?.runs).toEqual([])
  f.ok("finish", token, "--stopped-work")
  const next = f.ok("start", "Same goal")
  expect(next.data?.state).not.toMatchObject({ run_id: preview.data?.run_id })
  const previous = f.ok("history")
  expect(previous.data?.runs).toMatchObject([
    {
      run_id: preview.data?.run_id,
      goal: "Same goal",
      pr_description: pr,
      phases: [{ phase_index: 1, commit_id: commit, verify_log: log }],
    },
  ])
  expect(f.read(String(log))).toContain("exit=0")
  expect(f.read(pr)).toContain("Delivered greeting.")
  expect(f.ok("status").data?.state).toEqual(next.data?.state)
}, 30_000)
