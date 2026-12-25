import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as FeedbackService from "./FeedbackService.ts";

it.effect("always rejects feedback submissions with FeedbackOffError", () =>
  Effect.gen(function* () {
    const feedback = yield* FeedbackService.FeedbackService;
    for (const userRequested of [false, true]) {
      const exit = yield* Effect.exit(
        feedback.submit(
          {
            kind: "bug",
            subject: "general",
            expected: "expected",
            actual: "actual",
            workaround: "",
            userRequested,
            turns: 1,
          },
          { source: "mcp" },
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
        assert.equal(failure?._tag === "Fail" ? failure.error._tag : undefined, "FeedbackOffError");
      }
    }
  }).pipe(Effect.provide(FeedbackService.layer(() => []))),
);
