// Keep the CLI and its trusted home in a separate process. Each invocation
// still loads state from disk and gets a fresh set of workflow services.
import { createInterface } from "node:readline"
import { main } from "../cli/main.ts"

// JSON refusals normally go to stderr. Use one ordered stream for this driver.
console.error = console.log
for await (const line of createInterface({ input: process.stdin })) {
  const args: string[] = JSON.parse(line)
  await main([...args, "--json"])
}
