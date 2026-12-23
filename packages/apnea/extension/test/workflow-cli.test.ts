import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { afterEach, expect, test } from "bun:test"
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { ToolResult } from "../result.ts"

const cli = resolve(import.meta.dir, "../../dist/cli.js")
const roots: string[] = []
const sessions: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of sessions.splice(0)) await stop()
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

const done = "---\nstatus: done\n---\n"
const approved = "---\nstatus: done\nverdict: APPROVED\n---\nApproved.\n"
const pkg = (check = "test -f greeting.txt") =>
  done + "## Verify commands\n\n~~~sh\n" + check + "\n~~~\n"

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
  const child = spawn(
    process.execPath,
    [join(import.meta.dir, "cli-session.ts")],
    { cwd, env, timeout: 60_000 },
  )
  const output = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]()
  const exited = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  )
  let diagnostic = ""
  child.stderr.on("data", (chunk) => {
    diagnostic += String(chunk)
  })
  sessions.push(async () => {
    child.stdin.end()
    await exited
  })
  const call = async (...args: string[]): Promise<ToolResult> => {
    child.stdin.write(JSON.stringify(args) + "\n")
    const line = await output.next()
    if (line.done)
      throw new Error("CLI session ended during " + args[0] + " " + diagnostic)
    return JSON.parse(line.value)
  }
  const requireOk = (value: ToolResult) => {
    if (!value.ok) throw new Error(value.error)
    return value
  }
  const ok = async (...args: string[]) => requireOk(await call(...args))
  // Retry in a new instance of the packaged CLI, with no in-process state.
  const fresh = (...args: string[]) => {
    const result = run([process.execPath, cli, ...args, "--json"])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return requireOk(JSON.parse(result.stdout.toString()))
  }
  const dispatch = async (kind: string) =>
    String((await ok("dispatch", kind)).data?.artifact)
  const complete = async (kind: string, content: string) => {
    const file = await dispatch(kind)
    write(file, content)
    await ok("wait")
    return file
  }
  const phase = async (check?: string) => {
    await complete("plan", done + "Add a greeting.")
    await complete("plan_review", approved)
    const packageFile = await complete("phase_package", pkg(check))
    const result = await dispatch("code")
    write("greeting.txt", "hello\n")
    write(result, done + "Wrote the greeting.")
    await ok("wait")
    const review = await complete("code_review", approved)
    return { packageFile, review }
  }
  return {
    call,
    ok,
    phase,
    complete,
    write,
    read,
    vcs,
    identify,
    dispatch,
    home,
    fresh,
  }
}

for (const slug of ["hello/docs", "team/café", "team/fix+docs"])
  test(`the nested Git slug ${slug} survives an interrupted commit without a second commit`, async () => {
    const f = fixture()
    await f.ok("start", "Add greeting", `--slug=${slug}`)
    await f.phase()
    expect(await f.call("commit", "--done")).toMatchObject({
      ok: false,
      error: expect.stringContaining("commit-tree"),
    })
    f.identify()
    expect((await f.ok("status")).data?.state).toMatchObject({
      step: "committing",
    })
    f.fresh("commit")
    expect(f.vcs("rev-list", "--count", "HEAD")).toBe("2")
    expect(f.vcs("branch", "--show-current")).toBe(`apnea/${slug}`)
  }, 20_000)

test("coding cannot begin with ambiguous checks and the reviewer sees every selected command", async () => {
  const f = fixture()
  f.identify()
  await f.ok("start", "Verify two checks")
  const plan = await f.dispatch("plan")
  for (const count of [
    "-1",
    "0",
    "1.5",
    "2 phases",
    "9007199254740992",
    "1\nphase_count: 2",
  ]) {
    f.write(plan, "---\nstatus: done\nphase_count: " + count + "\n---\nPlan.")
    expect(await f.call("wait")).toMatchObject({
      ok: false,
      error: expect.stringContaining("phase_count"),
    })
  }
  f.write(plan, done + "Test both checks")
  await f.ok("wait")
  await f.complete("plan_review", approved)
  const file = await f.dispatch("phase_package")
  const checks = "~~~sh\nfalse\n~~~\n\n~~~bash\ntest -f greeting.txt\n~~~\n"
  for (const section of [
    "## Verification\n" + checks,
    "## Verification\n~~~sh\nfalse\n~~~\n## Verify commands\n~~~sh\ntrue\n~~~",
    "## Verify commands\n- Check\n    ~~~sh\n    false\n    ~~~\n~~~sh\ntrue\n~~~",
    "## Verify commands\n" + checks + "## Verify commands\n" + checks,
  ]) {
    f.write(file, done + section)
    expect(await f.call("wait")).toMatchObject({
      ok: false,
      error: expect.stringContaining("## Verify commands"),
    })
  }
  f.write(
    file,
    done + "## Setup\n~~~sh\necho example\n~~~\n## Verify commands\n" + checks,
  )
  await f.ok("wait")
  await f.complete("code", done + "Wrote greeting.")
  const review = await f.ok("dispatch", "code_review")
  const task = f.read(String(review.data?.task))
  expect(task).toContain("false")
  expect(task).toContain("test -f greeting.txt")
  expect(task).not.toContain("echo example")
  f.write(String(review.data?.artifact), approved)
  await f.ok("wait")
  expect(await f.call("commit")).toMatchObject({
    ok: false,
    error: expect.stringContaining("verify commands failed"),
  })
  expect(f.vcs("rev-list", "--count", "HEAD")).toBe("1")
}, 30_000)

for (const backend of ["git", "jj"] as const) {
  test.skipIf(backend === "jj" && !Bun.which("jj"))(
    `${backend} refuses unreviewed changes before and during verification then accepts a fresh review`,
    async () => {
      const f = fixture(backend)
      if (backend === "git") f.identify()
      await f.ok("start", "Approve only the reviewed change")
      const { packageFile, review } = await f.phase("printf ran > .apnea/ran")
      const checkRefusal = async () => {
        expect(await f.call("commit")).toMatchObject({
          ok: false,
          error: expect.stringContaining("review"),
        })
        expect((await f.ok("status")).data?.state).toMatchObject({
          step: "code_review",
          pending_commit: null,
        })
      }
      f.write("late.txt", "not reviewed")
      await checkRefusal()
      expect(() => f.read(".apnea/ran")).toThrow()
      const freshReview = await f.dispatch("code_review")
      f.write(review, approved + "Delayed response to the original task.")
      const replacement = await f.ok("dispatch", "code_review", "--redeliver")
      expect(replacement.data?.artifact).toBe(freshReview)
      expect(freshReview).not.toBe(review)
      expect(f.read(review)).toContain("Delayed response")
      f.write("late.txt", "changed before redelivery")
      const revised = String(
        (await f.ok("dispatch", "code_review", "--redeliver")).data?.artifact,
      )
      expect(revised).not.toBe(freshReview)
      f.write(revised, approved)
      await f.ok("wait")
      f.write(revised, approved + "Unreviewed verdict edit.")
      await checkRefusal()
      await f.complete("code_review", approved)
      f.write(packageFile, pkg("printf changed > greeting.txt"))
      await checkRefusal()
      expect(f.read("greeting.txt")).toBe("hello\n")
      await f.complete("code_review", approved)
      await checkRefusal()
      expect(f.read("greeting.txt")).toBe("changed")
      f.write(packageFile, pkg())
      await f.complete("code_review", approved)
      await f.ok("commit", "--done")
      expect((await f.ok("status")).data?.state).toMatchObject({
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

test("only the plan the reviewer actually sees can schedule the last phase", async () => {
  const f = fixture()
  await f.ok("start", "Review plan counts")
  const planText = (count: number) =>
    `---\nstatus: done\nphase_count: ${count}\n---\nWork in ${count} phases.`
  const plan = await f.complete("plan", planText(1))
  f.write(plan, planText(2))
  const review = await f.dispatch("plan_review")
  f.write(review, approved)
  await f.ok("wait")
  expect((await f.ok("status")).data?.state).toMatchObject({
    phase_count_hint: 2,
  })
}, 30_000)

for (const kind of ["plan_review", "code_review"] as const)
  test(`a stale ${kind} approval stays invalid after restoring the reviewed bytes and restarting`, async () => {
    const f = fixture()
    f.identify()
    await f.ok("start", "Require a new review")
    const plan = await f.complete("plan", done + "Implement greeting")
    let input = plan
    if (kind === "code_review") {
      await f.complete("plan_review", approved)
      input = await f.complete("phase_package", pkg())
      f.write("greeting.txt", "hello\n")
      await f.complete("code", done + "Wrote greeting")
    }
    const original = f.read(input)
    const file = await f.dispatch(kind)
    f.write(input, original + "\nNew requirement")
    f.write(file, approved)
    expect(await f.call("wait")).toMatchObject({
      ok: false,
      error: expect.stringContaining("--redeliver"),
    })
    const resume = f.fresh("resume")
    expect(resume.data?.human_next).toContain(
      "apnea dispatch " + kind + " --redeliver",
    )
    expect(resume.data?.next).toBeUndefined()
    f.write(input, original)
    expect((await f.call("wait")).ok).toBe(false)
    const fresh = String(
      (await f.ok("dispatch", kind, "--redeliver")).data?.artifact,
    )
    expect(fresh).not.toBe(file)
    expect(f.read(file)).toBe(approved)
    f.write(fresh, approved)
    expect((await f.ok("wait")).data?.step).toBe(
      kind === "plan_review" ? "phase_packaging" : "committing",
    )
  }, 30_000)

test("legacy code review redelivery cannot clear an invalidation while its package is missing", async () => {
  const f = fixture()
  await f.ok("start", "Old manual review")
  await f.complete("plan", done + "One change.")
  await f.complete("plan_review", approved)
  const file = await f.complete("phase_package", pkg())
  f.write("greeting.txt", "hello\n")
  await f.complete("code", done + "Wrote greeting.")
  const review = await f.dispatch("code_review")
  const saved = JSON.parse(f.read(".apnea/state.json"))
  delete saved.verify_format
  f.write(".apnea/state.json", JSON.stringify(saved))
  f.write(review, approved)
  const path = join(f.home, "repo", file)
  renameSync(path, path + ".backup")
  expect((await f.call("wait")).ok).toBe(false)
  expect((await f.call("dispatch", "code_review", "--redeliver")).ok).toBe(
    false,
  )
  expect(f.fresh("resume").data?.state).toMatchObject({
    invalidated_review: "code_review",
  })
  renameSync(path + ".backup", path)
  const fresh = await f.ok("dispatch", "code_review", "--redeliver")
  expect(fresh.data?.artifact).not.toBe(review)
  expect(f.read(review)).toBe(approved)
}, 30_000)

test("a legacy plan review without its digest cannot approve a rewritten plan", async () => {
  const f = fixture()
  await f.ok("start", "Old plan")
  const file = await f.complete("plan", done + "Original plan")
  const review = await f.dispatch("plan_review")
  const saved = JSON.parse(f.read(".apnea/state.json"))
  delete saved.plan_review_input
  f.write(".apnea/state.json", JSON.stringify(saved))
  f.write(file, done + "Revised plan")
  f.write(review, approved)
  expect((await f.call("wait")).ok).toBe(false)
  const fresh = await f.ok("dispatch", "plan_review", "--redeliver")
  expect(fresh.data?.artifact).not.toBe(review)
  f.write(String(fresh.data?.artifact), approved)
  expect((await f.ok("wait")).data?.step).toBe("phase_packaging")
}, 30_000)

test("a draft edit cannot silently change the scope after plan approval", async () => {
  const f = fixture()
  await f.ok("start", "Pin plan")
  const accepted =
    "---\nstatus: done\nphase_count: 1\n---\nOne approved change."
  const draft = await f.complete("plan", accepted)
  await f.complete("plan_review", approved)
  f.write(
    draft,
    accepted.replace("count: 1", "count: 2") + "\nAdd unapproved work",
  )
  const sent = await f.ok("dispatch", "phase_package")
  const pinned = draft.replace("/plan.md", "/approved-plan.md")
  expect(f.read(String(sent.data?.task))).toContain(pinned)
  expect(f.read(pinned)).toBe(accepted)
  f.write(String(sent.data?.artifact), pkg())
  await f.ok("wait")
  f.write(pinned, accepted + "\nEdited snapshot.")
  expect(await f.call("dispatch", "code")).toMatchObject({
    ok: false,
    error: expect.stringContaining("approved plan"),
  })
}, 30_000)
test("plan review redelivery after a product edit never reuses the old writer's path", async () => {
  const f = fixture()
  await f.ok("start", "Fresh attempt")
  await f.complete("plan", done + "Approved scope.")
  const original = await f.dispatch("plan_review")
  f.write("changed.txt", "new work")
  const replacement = await f.ok("dispatch", "plan_review", "--redeliver")
  expect(replacement.data?.artifact).not.toBe(original)
}, 30_000)
test("a rejection for a different phase package cannot consume the review allowance", async () => {
  const f = fixture()
  await f.ok("start", "Preserve rejected evidence")
  await f.complete("plan", done + "Build feature")
  await f.complete("plan_review", approved)
  const file = await f.complete("phase_package", pkg())
  f.write("greeting.txt", "hello")
  await f.complete("code", done + "Wrote greeting")
  const review = await f.dispatch("code_review")
  f.write(file, pkg("true"))
  f.write(
    review,
    "---\nstatus: done\nverdict: CHANGES_REQUIRED\n---\nChange behavior.",
  )
  expect(await f.call("wait")).toMatchObject({
    ok: false,
    error: expect.stringContaining("--redeliver"),
  })
  expect(f.fresh("resume").data?.state).toMatchObject({
    step: "code_review",
    required_rework: null,
    invalidated_review: "code_review",
  })
}, 30_000)

test("one recommendation drives two phases through both rework paths and a restart", async () => {
  const f = fixture()
  f.identify()
  let action = await f.ok("start", "Deliver two phases")
  const step = async (expected: string, body: string) => {
    expect(action.legal_next).toEqual(["dispatch_role"])
    expect(action.data?.next_args).toEqual({ kind: expected })
    const sent = await f.ok(
      "dispatch",
      String((action.data?.next_args as { kind: string }).kind),
    )
    expect(sent.legal_next).toEqual(["workflow_wait"])
    const path = String(sent.data?.artifact)
    f.write(path, body)
    if (expected === "plan") {
      expect((await f.ok("status")).legal_next).toEqual(["workflow_wait"])
      expect(f.fresh("resume").legal_next).toEqual(["workflow_wait"])
    }
    action = await f.ok("wait")
  }
  await step(
    "plan",
    "---\nstatus: done\nphase_count: 2\n---\nDeliver two phases.",
  )
  await step("plan_review", approved)
  for (const phase of [1, 2]) {
    await step("phase_package", pkg())
    f.write("greeting.txt", "revision " + phase)
    await step("code", done + "New greeting.")
    const rework = phase === 1 ? "phase_package" : "code"
    await step(
      "code_review",
      "---\nstatus: done\nverdict: CHANGES_REQUIRED\nrework: " +
        rework +
        "\n---\nFix the example.",
    )
    if (rework === "phase_package") await step("phase_package", pkg())
    await step("code", done + "Fixed it.")
    await step("code_review", approved)
    expect(action.legal_next).toEqual(["workflow_commit_phase"])
    const args = action.data?.next_args as { no_remaining_phases: boolean }
    expect(args).toEqual({ no_remaining_phases: phase === 2 })
    expect(f.fresh("resume").data?.next_args).toEqual(args)
    action = await f.ok(
      "commit",
      ...(args.no_remaining_phases ? ["--done"] : []),
    )
  }
  await step("pr_description", done + "Delivered both phases.")
  expect(action.legal_next).toBeUndefined()
}, 60_000)

test("finish keeps phase evidence, requires worker confirmation and leaves the next run independent", async () => {
  const f = fixture()
  f.identify()
  await f.ok("start", "Same goal")
  expect(await f.call("finish")).toMatchObject({
    ok: false,
    error: expect.stringContaining("done"),
  })
  await f.phase()
  const log = (await f.ok("commit", "--done")).data?.verify_log
  const commit = f.vcs("rev-parse", "HEAD")
  const pr = await f.complete("pr_description", done + "Delivered greeting.")
  const preview = await f.ok("finish")
  const token = "--confirm=" + preview.data?.confirmation
  const file = join(f.home, "repo", String(log))
  renameSync(file, file + ".real")
  symlinkSync(file + ".real", file)
  expect(await f.call("finish", token, "--stopped-work")).toMatchObject({
    ok: false,
    error: expect.stringContaining("evidence"),
  })
  rmSync(file)
  renameSync(file + ".real", file)
  expect((await f.call("abandon", token, "--stopped-work")).ok).toBe(false)
  expect(await f.call("finish", token)).toMatchObject({
    ok: false,
    error: expect.stringContaining("--stopped-work"),
  })
  expect((await f.call("finish", "--confirm=wrong", "--stopped-work")).ok).toBe(
    false,
  )
  expect((await f.ok("history")).data?.runs).toEqual([])
  await f.ok("finish", token, "--stopped-work")
  const next = await f.ok("start", "Same goal")
  expect(next.data?.state).not.toMatchObject({ run_id: preview.data?.run_id })
  const previous = await f.ok("history")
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
  rmSync(file)
  const damaged = await f.ok("history")
  expect(damaged.data?.runs).toMatchObject([
    { goal: "Same goal", unavailable_evidence: [log] },
  ])
  expect(damaged.message).toContain("Unavailable")
  expect((await f.ok("status")).data?.state).toEqual(next.data?.state)
}, 30_000)

test("doctor diagnoses missing tools and bindings without launching agents or creating state", async () => {
  const f = fixture()
  const config = join(f.home, ".config/apnea/config.json")
  const original = JSON.stringify({
    profiles: {
      available: {
        cmd_interactive: ["sh", "-c", "echo private-argument > launched"],
      },
      missing: { cmd_interactive: ["apnea-test-missing-executable"] },
    },
    roles: {
      planner: { profile: "available" },
      coder: { profile: "missing" },
      reviewer: { profile: "absent" },
    },
  })
  writeFileSync(config, original)
  const result = await f.ok("doctor")
  expect(result.data).toMatchObject({
    vcs: "git",
    model_access: "unverified",
    dispatch: "manual",
    ready: false,
    roles: {
      planner: { profile: "available", executable: "sh", status: "available" },
      coder: { profile: "missing", status: "missing_executable" },
      reviewer: { profile: "absent", status: "unknown_profile" },
    },
  })
  expect(JSON.stringify(result)).not.toContain("private-argument")
  expect(readFileSync(config, "utf8")).toBe(original)
  expect(() => f.read("launched")).toThrow()
  expect(() => f.read(".apnea/state.json")).toThrow()
})

test("doctor isolates a role with no command while start still rejects the invalid profile", async () => {
  const f = fixture()
  for (const incomplete of [
    {},
    { cmd_interactive: [] },
    { cmd_interactive: [""] },
  ]) {
    writeFileSync(
      join(f.home, ".config/apnea/config.json"),
      JSON.stringify({
        profiles: {
          local: { cmd_interactive: ["sh", "private-flag"] },
          incomplete,
        },
        roles: {
          planner: { profile: "local" },
          reviewer: { profile: "incomplete" },
          coder: { profile: "local" },
        },
      }),
    )
    const result = await f.ok("doctor")
    expect(result.data).toMatchObject({
      ready: false,
      roles: {
        planner: { status: "available" },
        reviewer: {
          profile: "incomplete",
          status: "missing_interactive_command",
        },
        coder: { status: "available" },
      },
    })
    expect(JSON.stringify(result)).not.toContain("private-flag")
    expect((await f.call("start", "invalid")).ok).toBe(false)
    expect(() => f.read(".apnea/state.json")).toThrow()
  }
})
