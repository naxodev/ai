import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, appendFileSync } from "node:fs"
import { join } from "node:path"

// The editor contract follows this release. Homebrew tracks the next one separately.
const version = "0.13.0"
const checksums = {
  arm64: "e7370c530d093f0e3091fb49a0251f541bfa2dcadc09f39acc78521e0f011c47",
  x86_64: "3762e9267659514fd361f3bed754be47ac28b416c4fa83098c88ff2a286eee79",
}
const { RUNNER_TEMP, GITHUB_PATH } = process.env
if (
  !RUNNER_TEMP ||
  !GITHUB_PATH ||
  process.platform !== "darwin" ||
  (process.arch !== "arm64" && process.arch !== "x64")
)
  throw new Error("Expected a macOS CI runner")
const arch = process.arch === "x64" ? "x86_64" : "arm64"
const dir = mkdtempSync(join(RUNNER_TEMP, "vim-parity-"))
const name = `nvim-macos-${arch}`
const archive = join(dir, `${name}.tar.gz`)
const source = `https://github.com/neovim/neovim/releases/download/v${version}/${name}.tar.gz`
execFileSync(
  "curl",
  [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--max-time",
    "60",
    "--retry",
    "2",
    "--output",
    archive,
    source,
  ],
  { timeout: 190_000 },
)
const actual = createHash("sha256").update(readFileSync(archive)).digest("hex")
if (actual !== checksums[arch])
  throw new Error(`Neovim ${version} checksum mismatch`)
execFileSync("tar", ["-xzf", archive, "-C", dir], { timeout: 30_000 })
const bin = join(dir, name, "bin")
const installed = execFileSync(join(bin, "nvim"), ["--version"], {
  timeout: 10_000,
  encoding: "utf8",
}).split("\n")[0]
if (installed !== `NVIM v${version}`)
  throw new Error(`Unexpected Neovim version: ${installed}`)
console.log(installed)
appendFileSync(GITHUB_PATH, bin + "\n")
