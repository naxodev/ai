import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { fakeConfigLayer } from "../test/fake-config.ts"
import { fakeVcsLayer } from "../test/fake-vcs.ts"
import { fakeHerdrLayer } from "../test/fake-herdr.ts"
import { itEffect } from "../test/it-effect.ts"
import { HerdrError } from "../errors.ts"
import { doctorWorkflow } from "./doctor.ts"

for (const [availability, dispatch] of [
  ["available", "interactive"],
  ["unavailable", "manual"],
  [new HerdrError({ message: "private pane output" }), "blocked"],
] as const) {
  itEffect(
    `doctor predicts ${dispatch} dispatch without touching worker panes`,
    () => {
      const herdr = fakeHerdrLayer({ enabled: true, availability })
      const layer = Layer.mergeAll(
        herdr.layer,
        fakeConfigLayer(),
        fakeVcsLayer().layer,
      )
      return Effect.gen(function* () {
        const result = yield* doctorWorkflow("/proj", () => true)
        expect(result.data).toMatchObject({
          dispatch,
          ready: dispatch !== "blocked",
        })
        expect(JSON.stringify(result)).not.toContain("private pane output")
        expect(herdr.recorder.interactiveCalls).toHaveLength(0)
        expect(herdr.recorder.paneRuns).toHaveLength(0)
      }).pipe(Effect.provide(layer))
    },
  )
}
