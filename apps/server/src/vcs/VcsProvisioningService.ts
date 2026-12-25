import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { VcsInitInput } from "@t3tools/contracts/git";
import {
  type VcsDriverKind,
  type VcsError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts/vcs";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

export class VcsProvisioningService extends Context.Service<
  VcsProvisioningService,
  {
    readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
  }
>()("t3/vcs/VcsProvisioningService") {}

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;

  const initRepository: VcsProvisioningService["Service"]["initRepository"] = Effect.fn(
    "VcsProvisioningService.initRepository",
  )(function* (input) {
    let kind: VcsDriverKind;
    if (input.kind === undefined) {
      kind = yield* registry.resolveDefaultProvisioningKind(input.cwd);
    } else if (input.kind === "unknown") {
      return yield* new VcsUnsupportedOperationError({
        operation: "VcsProvisioningService.initRepository",
        kind: input.kind,
        detail: "A concrete VCS plugin kind is required for repository provisioning.",
      });
    } else {
      kind = input.kind;
    }

    const driver = yield* registry.get(kind, { cwd: input.cwd });
    yield* driver.initRepository({ ...input, kind });
    yield* registry.invalidateCache;
  });

  return VcsProvisioningService.of({
    initRepository,
  });
});

export const layer = Layer.effect(VcsProvisioningService, make);
