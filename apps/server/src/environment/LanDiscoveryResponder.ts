import * as NodeOS from "node:os";

import { startLanDiscoveryResponder } from "@t3tools/shared/lanDiscovery";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

/**
 * Answers local-network UDP discovery probes while this server is remote-reachable
 * (i.e. Network access is enabled or the server is bound beyond loopback).
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (EnvironmentAuthPolicy.resolveServerAuthPolicy(config) !== "remote-reachable") {
      return;
    }
    if (config.port <= 0) {
      return;
    }
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const hostname = NodeOS.hostname();

    yield* startLanDiscoveryResponder({
      getAnnouncement: () =>
        serverEnvironment.getDescriptor.pipe(
          Effect.map((descriptor) => ({
            environmentId: descriptor.environmentId,
            label: descriptor.label,
            hostname,
            port: config.port,
            os: descriptor.platform.os === "unknown" ? null : descriptor.platform.os,
          })),
        ),
    });
  }),
);
