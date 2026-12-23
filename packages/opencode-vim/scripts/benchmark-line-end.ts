import { runImplementation } from "../tests/parity-harness.ts"

// Keep the first line fixed. Unrelated pasted text should not affect a local motion.
for (const size of [1024, 16_384, 65_536, 131_072]) {
  const text = "status ready\n".repeat(Math.ceil(size / 13)).slice(0, size)
  const input = { name: "line end", text, cursor: 0, keys: ["$"] }
  const measure = () => {
    const start = performance.now()
    const result = runImplementation(input)
    const elapsed = performance.now() - start
    if (result.cursor !== 11)
      throw new Error("Line end missed the final character")
    return elapsed
  }
  for (let i = 0; i < 4; i++) measure()
  const times = Array.from({ length: 21 }, measure).sort((a, b) => a - b)
  console.log(
    `${size} characters · median ${times[10]?.toFixed(3)} ms · p95 ${times[19]?.toFixed(3)} ms`,
  )
}
