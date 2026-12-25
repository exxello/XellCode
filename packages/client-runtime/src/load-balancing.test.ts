import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import {
  chooseLoadBalancedEnvironment,
  formatHostLoadSummary,
  loadPreferenceForWeight,
  summarizeLoadPreferences,
} from "./load-balancing.ts";

const NOW = 100_000;

const resources = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: NOW - 1_000,
  cpuUtilization: 0.2,
  cpuCount: 16,
  availableMemoryBytes: 24 * 1e9,
  totalMemoryBytes: 32 * 1e9,
  diskFreeBytes: 200 * 1e9,
  diskTotalBytes: 1_000 * 1e9,
  activeRuns: 0,
  ...overrides,
});

describe("load-balancing", () => {
  it("routes away from busy machines using activeRuns and pendingRuns before CPU spikes", () => {
    const picked = chooseLoadBalancedEnvironment(
      [
        {
          environmentId: "pc-1",
          resources: resources({ cpuCount: 16, cpuUtilization: 0.15, activeRuns: 2 }),
          receivedAt: NOW - 500,
          weight: 50,
        },
        {
          environmentId: "pc-2",
          resources: resources({ cpuCount: 12, cpuUtilization: 0.2, activeRuns: 0 }),
          receivedAt: NOW - 500,
          weight: 50,
        },
      ],
      NOW,
    );
    expect(picked).toBe("pc-2");

    const burstPicked = chooseLoadBalancedEnvironment(
      [
        {
          environmentId: "pc-1",
          resources: resources({ cpuCount: 16, activeRuns: 0 }),
          receivedAt: NOW - 500,
          weight: 50,
          pendingRuns: 1,
        },
        {
          environmentId: "pc-2",
          resources: resources({ cpuCount: 16, activeRuns: 0 }),
          receivedAt: NOW - 500,
          weight: 50,
          pendingRuns: 0,
        },
      ],
      NOW,
    );
    expect(burstPicked).toBe("pc-2");
  });

  it("formats live host load summaries and preference summaries consistently", () => {
    expect(formatHostLoadSummary(resources({ cpuUtilization: 0.234, activeRuns: 0 }))).toBe(
      "23% CPU · 24.0 GB free · Idle",
    );
    expect(formatHostLoadSummary(resources({ cpuUtilization: 0.72, activeRuns: 3 }))).toBe(
      "72% CPU · 24.0 GB free · 3 active",
    );
    expect(formatHostLoadSummary(null)).toBeNull();

    expect(loadPreferenceForWeight(undefined)).toBe(50);
    expect(loadPreferenceForWeight(0)).toBe(0);
    expect(loadPreferenceForWeight(15)).toBe(25);
    expect(loadPreferenceForWeight(90)).toBe(100);

    expect(
      summarizeLoadPreferences(
        [
          { environmentId: "pc-1", label: "Workstation" },
          { environmentId: "pc-2", label: "RenderBox" },
          { environmentId: "pc-3", label: "Laptop" },
        ],
        { "pc-1": 100, "pc-2": 50, "pc-3": 0 },
      ),
    ).toBe("Workstation prefer · Laptop manual only");
  });
});
