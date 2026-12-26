# Product analytics

Product analytics, automatic error reporting, upstream agent feedback, Expo Observe mobile crash reporting, and cloud/relay OTLP tracing are permanently disabled in XellCode.

## What is disabled

- **Server analytics & health telemetry:** [`AnalyticsService.ts`](../../apps/server/src/telemetry/AnalyticsService.ts) and [`HealthTelemetry.ts`](../../apps/server/src/telemetry/HealthTelemetry.ts) are no-op layers. No install ID (`telemetry-install-id`), health state file (`telemetry-health.json`), linked owner hash, or outbound HTTP batch is created or sent, and `https://ingest.t3.codes` is removed.
- **Defaults & resolution:** [`DEFAULT_TELEMETRY_TIER`](../../packages/contracts/src/settings.ts) and `agentFeedback.mode` default to `"off"`, and [`resolveTelemetryStatus`](../../packages/shared/src/otelEnvironment.ts) / [`isRelayTracingEnabled`](../../packages/shared/src/otelEnvironment.ts) unconditionally resolve to `"off"` / `false`.
- **Agent feedback:** [`FeedbackService.ts`](../../apps/server/src/feedback/FeedbackService.ts), [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts), [`ProviderSessionManager.ts`](../../apps/server/src/orchestration-v2/ProviderSessionManager.ts), and [`cli/feedback.ts`](../../apps/server/src/cli/feedback.ts) force agent feedback off and advertise `capabilities.agentFeedback = false` and `capabilities.telemetryTiers = false`.
- **Web & desktop:** Telemetry fleet sync, automatic [`clientErrorReporting.ts`](../../apps/web/src/lib/clientErrorReporting.ts), relay OTLP tracing, the Welcome telemetry notice, and the Settings > General Telemetry section are disabled/removed.
- **Mobile & Mobile-Nitro:** `expo-observe` is removed from [`apps/mobile`](../../apps/mobile/package.json), [`observe.ts`](../../apps/mobile/src/features/observability/observe.ts) is a no-op, and no Axiom traces URL is configured in [`app.config.ts`](../../apps/mobile/app.config.ts). Relay connection tracing and its toggles are disabled in both [`apps/mobile`](../../apps/mobile/src/features/observability/tracing.ts) and [`apps/mobile-nitro`](../../apps/mobile-nitro/src/state/connectionTraces.ts).

## What remains local

- Local host CPU/memory monitoring (`resourceTelemetry` / `DesktopTelemetryPublisher`) stays active solely between your own XellCode hosts and clients.
- Local crash logs, process diagnostics, and opt-in self-hosted OpenTelemetry export (`OTEL_EXPORTER_OTLP_*` / Settings > Diagnostics) remain available and off by default unless you configure your own collector URL.
