import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as AnalyticsService from "./AnalyticsService.ts";

it.effect("AnalyticsService is permanently disabled and sends nothing", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    assert.deepStrictEqual(yield* analytics.status, {
      effectiveTier: "off",
      configuredTier: "off",
    });
    assert.isFalse(yield* analytics.record("client.turn.requested", { surface: "web" }));
    assert.isFalse(
      yield* analytics.recordError({
        runtime: "server",
        source: "test",
        errorTag: "TestError",
      }),
    );
    assert.deepStrictEqual(
      yield* analytics.setTier({
        tier: "full",
        raise: true,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      {
        effectiveTier: "off",
        configuredTier: "off",
      },
    );
    yield* analytics.recordOwners([{ source: "connect", ownerId: "abc" }], "server");
    const scope = yield* Scope.make();
    yield* analytics
      .watchOwners([{ source: "device", ownerId: "def" }], "client")
      .pipe(Scope.provide(scope));
    yield* Scope.close(scope, Exit.void);
    yield* analytics.flush;
    const changes = yield* Stream.runCollect(analytics.statusChanges);
    assert.equal(changes.length, 0);
  }).pipe(Effect.provide(AnalyticsService.layer)),
);
