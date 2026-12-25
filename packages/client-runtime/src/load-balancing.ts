import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { mSource, msg, type M } from "gt-i18n";

export const LOAD_BALANCING_PREFERENCES = [
  { value: 100, label: msg("Prefer") },
  { value: 50, label: msg({ context: "load balancing preference" })`Normal` },
  { value: 25, label: msg("Less often") },
  { value: 0, label: msg("Manual only") },
] as const;

export type LoadPreference = (typeof LOAD_BALANCING_PREFERENCES)[number]["value"];

const LOAD_PREFERENCE_SUMMARY_LABELS = {
  100: ({ environment }: { environment: string }) => msg`${{ environment }} prefer`,
  25: ({ environment }: { environment: string }) => msg`${{ environment }} less often`,
  0: ({ environment }: { environment: string }) => msg`${{ environment }} manual only`,
} as const;

export function loadPreferenceForWeight(weight: number | undefined): LoadPreference {
  if (weight === undefined || weight === 50) return 50;
  if (weight === 0) return 0;
  return weight < 50 ? 25 : 100;
}

export function summarizeLoadPreferences(
  environments: ReadonlyArray<{ readonly environmentId: string; readonly label: string }>,
  weights: Readonly<Record<string, number>>,
  resolve: M = mSource,
): string | null {
  const parts = environments.flatMap((environment) => {
    const preference = loadPreferenceForWeight(weights[environment.environmentId]);
    return preference === 50
      ? []
      : [resolve(LOAD_PREFERENCE_SUMMARY_LABELS[preference]({ environment: environment.label }))];
  });
  return parts.length === 0 ? null : parts.join(" · ");
}

const GB = 1e9;

export function formatHostLoadSummary(
  resources: HostResourcesSnapshot | null | undefined,
  resolve: M = mSource,
): string | null {
  if (!resources) return null;
  const parts: Array<string> = [];
  if (resources.cpuUtilization !== null) {
    const cpuPercent = String(Math.round(Math.min(1, Math.max(0, resources.cpuUtilization)) * 100));
    parts.push(resolve(msg`${{ cpuPercent }}% CPU`));
  }
  if (resources.totalMemoryBytes > 0) {
    const freeGb = (Math.max(0, resources.availableMemoryBytes) / GB).toFixed(1);
    parts.push(resolve(msg`${{ freeGb }} GB free`));
  }
  if (resources.activeRuns !== undefined) {
    parts.push(
      resources.activeRuns === 0
        ? resolve(msg({ context: "host load idle status" })`Idle`)
        : resolve(msg`${{ count: String(resources.activeRuns) }} active`),
    );
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
    /** Optional client-known in-flight runs not yet reflected in `resources.activeRuns`. */
    pendingRuns?: number | undefined;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const {
    environmentId,
    resources,
    receivedAt,
    weight,
    alwaysOn,
    pendingRuns,
  } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
    if (memoryAvailable <= 0.05) continue;
    const activeRuns = Math.max(0, (resources.activeRuns ?? 0) + (pendingRuns ?? 0));
    const score =
      (weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable) /
      (1 + activeRuns);
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
}
