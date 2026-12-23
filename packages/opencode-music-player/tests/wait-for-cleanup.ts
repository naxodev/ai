// The renderer can be idle after unmount. Keep the test event loop active
// while unreferenced retries run, with a deadline independent of frame count.
export async function waitForCleanup(accepted: () => boolean) {
  const deadline = performance.now() + 3000
  while (!accepted()) {
    if (performance.now() >= deadline)
      throw new Error(
        "The renderer did not receive the expected artwork deletion within 3 seconds",
      )
    await Bun.sleep(10)
  }
}
