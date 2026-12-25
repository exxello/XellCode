import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import type * as RelayTracing from "@t3tools/shared/relayTracing";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Relay client tracing is permanently disabled in XellCode. */
export const allowedFor = (
  _env: Readonly<Record<string, string | undefined>>,
  _policy: ManagedPolicySummary | undefined,
  _configuredTier?: TelemetryTier,
) => false;

/** Relay client tracing is permanently disabled in XellCode. */
export const relayLayer = <E, R>(
  _resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  _savedTier: (set: (tier: TelemetryTier) => void) => Effect.Effect<void, E, R>,
  _tracingConfig?: RelayTracing.RelayClientTracingConfig | null,
) => Layer.empty;

export const layerHeadlessRelayClient = Layer.empty;

export const layerServerRelayBroker = Layer.empty;
