import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import {
  checkOpenCodeCompatibility,
  matchesOpenCodeVersion,
  compatibility,
  hostDependencies,
} from "../../../scripts/opencode-compatibility.ts"
import { packedRegistry } from "../../../scripts/packed-registry.ts"

await checkOpenCodeCompatibility()
const openCodePin = compatibility.host.version
const expectedOpenCode = `${compatibility.host.binary} v${openCodePin}`
const linuxClipboard = process.env.OPENCODE_VIM_SMOKE_X11 === "1"
if (linuxClipboard && (process.platform !== "linux" || !process.env.DISPLAY))
  throw new Error(
    "X11 clipboard smoke requires Linux and an isolated Xvfb DISPLAY",
  )

const socket = `opencode-vim-smoke-${process.pid}-${crypto.randomUUID()}`
const session = "smoke"
const tmux = (...args: string[]) =>
  Bun.spawnSync(["tmux", "-L", socket, ...args], {
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  })
const stripAnsi = (value: string) =>
  value
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g, "")
    .replaceAll("\r", "")
const capturePane = () => {
  const captured = tmux("capture-pane", "-p", "-e", "-t", session)
  return stripAnsi(captured.stdout.toString())
}
const waitForPane = async (
  matches: (pane: string) => boolean,
  description: string,
  attempts = 80,
) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pane = capturePane()
    if (matches(pane)) return
    if (/\b\d+ plugins? failed\b/.test(pane)) {
      tmux("send-keys", "-t", session, "-l", "/plugins")
      tmux("send-keys", "-t", session, "Enter")
      await Bun.sleep(500)
      tmux("send-keys", "-t", session, "Enter")
      await Bun.sleep(500)
      throw new Error(
        `OpenCode reported a plugin failure while waiting for ${description}`,
      )
    }
    await Bun.sleep(250)
  }
  throw new Error(`timed out waiting for ${description}`)
}
const waitForFooter = (label: string) =>
  waitForPane(
    (pane) => pane.replaceAll(/\s/g, "").includes(`--${label}--`),
    `-- ${label} --`,
  )
const runTmux = (...args: string[]) => {
  const result = tmux(...args)
  if (!result.success)
    throw new Error(
      `tmux ${args[0]} failed: ${stripAnsi(result.stderr.toString())}`,
    )
}
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

const packed = Bun.spawnSync(["npm", "pack", "--silent"], {
  timeout: 30_000,
  stdout: "pipe",
  stderr: "pipe",
})
if (!packed.success) throw new Error(`npm pack failed: ${packed.stderr}`)

const archiveName = packed.stdout.toString().trim().split("\n").at(-1)
if (!archiveName) throw new Error("npm pack did not produce an archive")

const archive = resolve(archiveName)
const work = await mkdtemp(join(tmpdir(), "opencode-vim-smoke-"))

try {
  await writeFile(
    join(work, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: {
        "@naxodev/opencode-vim": `file:${archive}`,
        [compatibility.host.package]: openCodePin,
      },
    }),
  )

  console.log(`Installing packed Vim plugin and OpenCode ${openCodePin}`)
  const install = Bun.spawnSync(
    ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd: work,
      timeout: 180_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  if (!install.success)
    throw new Error(`package install failed: ${install.stderr}`)

  const cliHook = Bun.spawnSync(
    [
      "node",
      join(work, "node_modules", compatibility.host.package, "postinstall.mjs"),
    ],
    { cwd: work, timeout: 30_000, stdout: "pipe", stderr: "pipe" },
  )
  if (!cliHook.success)
    throw new Error(`CLI installation hook failed: ${cliHook.stderr}`)

  console.log("Checking the isolated OpenCode executable")
  const openCodeBinary = await realpath(
    join(work, "node_modules", ".bin", compatibility.host.binary),
  )
  const openCodeVersion = Bun.spawnSync([openCodeBinary, "--version"], {
    cwd: work,
    timeout: 10_000,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (
    !openCodeVersion.success ||
    !matchesOpenCodeVersion(openCodeVersion.stdout.toString())
  )
    throw new Error(
      `temporary OpenCode install must provide ${expectedOpenCode}, received ${JSON.stringify(openCodeVersion.stdout.toString())}`,
    )

  for (const name of Object.keys(hostDependencies)) {
    if (
      await Bun.file(join(work, "node_modules", name, "package.json")).exists()
    )
      throw new Error(
        `Host-provided ${name} must not be installed in the smoke consumer`,
      )
  }

  const registry = await packedRegistry([archive])
  const nameHome = join(work, "package-name")
  const nameConfig = join(nameHome, "config", "opencode")
  await mkdir(nameConfig, { recursive: true })
  await writeFile(
    join(nameConfig, "cli.json"),
    JSON.stringify({
      plugins: [
        {
          package: "@naxodev/opencode-vim",
          options: { startMode: "normal", clipboard: "none" },
        },
      ],
    }),
  )
  try {
    const named = Bun.spawnSync(
      [
        "tmux",
        "-L",
        socket,
        "new-session",
        "-d",
        "-s",
        session,
        "-c",
        nameHome,
        "-x",
        "240",
        "-y",
        "40",
        [openCodeBinary, "--standalone", nameHome].map(shellQuote).join(" "),
      ],
      {
        env: {
          ...process.env,
          HOME: nameHome,
          XDG_CONFIG_HOME: join(nameHome, "config"),
          XDG_CACHE_HOME: join(nameHome, "cache"),
          XDG_DATA_HOME: join(nameHome, "data"),
          XDG_STATE_HOME: join(nameHome, "state"),
          npm_config_registry: registry.url,
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_CONFIG_PROJECT_DISABLE: "1",
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        },
        timeout: 10_000,
      },
    )
    if (!named.success)
      throw new Error(`Package-name launch failed: ${named.stderr}`)
    await waitForPane(
      (pane) => pane.replaceAll(/\s/g, "").includes("--NORMAL--"),
      "package-name NORMAL footer",
      720,
    )
    registry.assertInstalled("@naxodev/opencode-vim")
    console.log(
      "OpenCode installed the packed package by name from an empty cache; startMode=normal took effect.",
    )
  } catch (error) {
    const log = await readFile(
      join(nameHome, "data", "opencode", "log", "opencode.log"),
      "utf8",
    ).catch(() => "(host log unavailable)")
    throw new Error(
      `Package-name Vim smoke failed: ${error}\n${capturePane()}\nHost log:\n${log.slice(-24000)}`,
    )
  } finally {
    tmux("kill-server")
    await registry.stop()
  }

  const tuiEntry = join(
    work,
    "node_modules",
    "@naxodev",
    "opencode-vim",
    "dist",
    "tui.js",
  )
  const reloadMarker = join(work, "reload.log")
  type Revision = "initial" | "updated"
  const entry = (
    revision: Revision,
  ) => `import { appendFileSync } from "node:fs"
const marker = process.env.OPENCODE_VIM_SMOKE_MARKER
if (marker) appendFileSync(marker, "${revision}\\n")
export { default } from "./index.js"
`
  await writeFile(tuiEntry, entry("initial"))
  const waitForRevision = async (revision: Revision) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const loaded = await readFile(reloadMarker, "utf8").catch(() => "")
      if (loaded.split("\n").includes(revision)) return
      await Bun.sleep(250)
    }
    throw new Error(`timed out waiting for the ${revision} Vim plugin module`)
  }

  const config = join(work, "xdg", "config", "opencode")
  await mkdir(config, { recursive: true })
  await writeFile(
    join(config, "cli.json"),
    JSON.stringify({
      plugins: [
        {
          package: dirname(tuiEntry),
          // Opt in only under a dedicated Xvfb display; ordinary smokes never write the desktop clipboard.
          options: { clipboard: linuxClipboard ? "xclip" : "none" },
        },
      ],
    }),
  )

  const env = {
    ...process.env,
    HOME: work,
    XDG_CONFIG_HOME: join(work, "xdg", "config"),
    XDG_STATE_HOME: join(work, "xdg", "state"),
    XDG_DATA_HOME: join(work, "xdg", "data"),
    XDG_CACHE_HOME: join(work, "xdg", "cache"),
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_VIM_SMOKE_MARKER: reloadMarker,
  }
  const command = [openCodeBinary, "--standalone", "--log-level", "debug", work]
    .map(shellQuote)
    .join(" ")
  let stage = "launching OpenCode"
  try {
    const launched = Bun.spawnSync(
      [
        "tmux",
        "-L",
        socket,
        "new-session",
        "-d",
        "-s",
        session,
        "-c",
        work,
        "-x",
        "240",
        "-y",
        "40",
        command,
      ],
      { env, timeout: 10_000, stdout: "pipe", stderr: "pipe" },
    )
    if (!launched.success)
      throw new Error(
        `tmux new-session failed: ${stripAnsi(launched.stderr.toString())}`,
      )

    stage = "waiting for INSERT"
    await waitForFooter("INSERT")
    await waitForRevision("initial")
    stage = "entering abc"
    runTmux("send-keys", "-t", session, "-l", "abc")
    stage = "leaving insert mode"
    runTmux("send-keys", "-t", session, "Escape")
    stage = "waiting for NORMAL"
    await waitForFooter("NORMAL")
    for (const [encoding, sequence] of [
      ["raw", "."],
      ["Kitty", "\x1b[46u"],
    ] as const) {
      stage = `repeating a deletion through the real host keymap (${encoding})`
      runTmux("send-keys", "-t", session, "-l", "0x")
      await waitForPane(
        (pane) => /┃\s+bc\s*$/m.test(pane),
        "deleted prompt text bc",
      )
      runTmux("send-keys", "-t", session, "-l", sequence)
      await waitForPane(
        (pane) => /┃\s+c\s*$/m.test(pane),
        "dot-repeat prompt text c",
      )
      stage = "undoing the repeat and original deletion separately"
      runTmux("send-keys", "-t", session, "-l", "u")
      await waitForPane((pane) => /┃\s+bc\s*$/m.test(pane), "undo repeat to bc")
      runTmux("send-keys", "-t", session, "-l", "u")
      await waitForPane(
        (pane) => /┃\s+abc\s*$/m.test(pane),
        "undo original edit to abc",
      )
    }
    stage = "setting the unnamed register"
    runTmux("send-keys", "-t", session, "-l", "0")
    runTmux("send-keys", "-t", session, "-l", "y")
    await Bun.sleep(100)
    runTmux("send-keys", "-t", session, "-l", "l")
    stage = "recording undo history"
    runTmux("send-keys", "-t", session, "-l", "x")
    await waitForPane((pane) => pane.includes("bc"), "prompt text bc")
    runTmux("send-keys", "-t", session, "-l", "v")
    await waitForFooter("VISUAL")
    stage = "reloading during visual mode"
    // Publish a complete edit by rename. Re-importing the original module
    // cannot satisfy the updated marker, even if startup loads it twice.
    await writeFile(tuiEntry + ".next", entry("updated"))
    await rename(tuiEntry + ".next", tuiEntry)
    await waitForRevision("updated")
    await waitForFooter("VISUAL")
    stage = "restoring undo history after reload"
    runTmux("send-keys", "-t", session, "Escape")
    await waitForFooter("NORMAL")
    runTmux("send-keys", "-t", session, "-l", "u")
    await waitForPane(
      (pane) => pane.includes("abc"),
      "restored prompt text abc",
    )
    stage = "restoring the unnamed register after reload"
    runTmux("send-keys", "-t", session, "-l", "p")
    await waitForPane(
      (pane) => pane.includes("aabc"),
      "pasted prompt text aabc",
    )
    stage = "changing the visual line"
    runTmux("send-keys", "-t", session, "-l", "V")
    await waitForFooter("VISUAL")
    runTmux("send-keys", "-t", session, "-l", "C")
    stage = "waiting for INSERT after change"
    await waitForFooter("INSERT")
    if (capturePane().includes("aabc"))
      throw new Error("visual C left the original prompt text unchanged")
    stage = "checking literal line-end motion"
    runTmux("send-keys", "-t", session, "-l", "abc")
    runTmux("send-keys", "-t", session, "Escape")
    await waitForFooter("NORMAL")
    runTmux("send-keys", "-t", session, "-l", "0$")
    runTmux("send-keys", "-t", session, "-l", "a")
    await waitForFooter("INSERT")
    runTmux("send-keys", "-t", session, "-l", "X")
    await waitForPane((pane) => pane.includes("abcX"), "prompt text abcX")
    stage = "checking change to line end"
    runTmux("send-keys", "-t", session, "Escape")
    await waitForFooter("NORMAL")
    runTmux("send-keys", "-t", session, "-l", "0c$")
    await waitForFooter("INSERT")
    if (capturePane().includes("abcX"))
      throw new Error("c$ left the original prompt text unchanged")
    stage = "comparing word deletion before and after visual selection"
    runTmux("send-keys", "-t", session, "-l", "Review the release checklist.")
    runTmux("send-keys", "-t", session, "Escape")
    await waitForFooter("NORMAL")
    const wordDeletionFailures: string[] = []
    for (const visualFirst of [false, true]) {
      if (visualFirst) {
        runTmux("send-keys", "-t", session, "-l", "0wwv2e")
        await waitForFooter("VISUAL")
        runTmux("send-keys", "-t", session, "Escape")
        await waitForFooter("NORMAL")
      }
      runTmux("send-keys", "-t", session, "-l", "0dw")
      await waitForPane(
        (pane) => !pane.includes("Review the release checklist."),
        "word deletion",
      )
      const deleted = capturePane()
      if (!/┃\s+the release checklist\.\s*$/m.test(deleted))
        wordDeletionFailures.push(
          `${visualFirst ? "after visual" : "without visual"}: ${deleted
            .split("\n")
            .find((line) => line.includes("release checklist."))
            ?.trim()}`,
        )
      else {
        runTmux("send-keys", "-t", session, "-l", ".")
        await waitForPane(
          (pane) => /┃\s+release checklist\.\s*$/m.test(pane),
          "repeat word deletion",
        )
        runTmux("send-keys", "-t", session, "-l", "u")
        await waitForPane(
          (pane) => /┃\s+the release checklist\.\s*$/m.test(pane),
          "undo repeated word deletion",
        )
      }
      runTmux("send-keys", "-t", session, "-l", "u")
      await waitForPane(
        (pane) => pane.includes("Review the release checklist."),
        "undo word deletion",
      )
    }
    if (wordDeletionFailures.length)
      throw new Error(wordDeletionFailures.join("\n"))
    runTmux("send-keys", "-t", session, "-l", "0c$")
    await waitForFooter("INSERT")
    if (linuxClipboard) {
      stage = "round-tripping Unicode through the isolated X11 clipboard"
      const text = "Café 音楽 🎵"
      runTmux("send-keys", "-t", session, "-l", text)
      runTmux("send-keys", "-t", session, "Escape")
      await waitForFooter("NORMAL")
      runTmux("send-keys", "-t", session, "-l", "0v$y")
      let received = ""
      for (let attempt = 0; attempt < 20; attempt++) {
        const read = Bun.spawnSync(["xclip", "-selection", "clipboard", "-o"], {
          env,
          timeout: 1_000,
          stdout: "pipe",
          stderr: "pipe",
        })
        received = read.stdout.toString()
        if (read.success && received === text) break
        await Bun.sleep(100)
      }
      if (received !== text)
        throw new Error(
          `Unicode clipboard mismatch: ${JSON.stringify(received)}`,
        )
      runTmux("send-keys", "-t", session, "-l", "0c$")
      await waitForFooter("INSERT")
    }
    stage = "submitting a harmless shell command through the host"
    // Octal escapes keep the expected output distinct from the text in the prompt.
    runTmux(
      "send-keys",
      "-t",
      session,
      "-l",
      "!printf '\\126\\111\\115\\137\\123\\125\\102\\115\\111\\124\\117\\113'",
    )
    runTmux("send-keys", "-t", session, "Enter")
    await waitForPane(
      (pane) => pane.includes("VIM_SUBMITOK"),
      "submitted shell output",
    )
  } catch (error) {
    const pane = capturePane()
    const detail = error instanceof Error ? error.message : String(error)
    const log = await readFile(
      join(work, "xdg", "data", "opencode", "log", "opencode.log"),
      "utf8",
    ).catch(() => "(host log unavailable)")
    throw new Error(
      `OpenCode package smoke failed during ${stage}: ${detail}\n\nSanitized pane:\n${pane || "(empty)"}\nHost log:\n${log.slice(-30000)}`,
    )
  } finally {
    tmux("kill-server")
  }

  console.log(
    "OpenCode loaded the installed package and rendered its Vim footer.",
  )
} finally {
  await rm(work, { recursive: true, force: true })
  await rm(archive, { force: true })
}
