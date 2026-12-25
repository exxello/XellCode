import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpCapabilitiesInput,
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

const RESERVATION_TTL_MS = 30_000;
const PEER_PROBE_TIMEOUT = Duration.seconds(5);
const OVERLOADED_CPU = 0.95;
const LOW_MEMORY_SHARE = 0.05;
const ELEVATED_PRESSURE_FACTOR = 0.5;
const NON_WORKTREE_BUSY_PENALTY = 0.15;
const GB = 1e9;

const RemoteCapabilitiesTool = Tool.make("orchestrator_capabilities", {
  parameters: OrchestratorMcpCapabilitiesInput,
  success: OrchestratorMcpCapabilitiesResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

export interface ClusterMachinePressure {
  readonly memory: HostPressureLevel;
  readonly cpu: HostPressureLevel;
  readonly io: HostPressureLevel;
  readonly disk: HostPressureLevel;
}

export interface ClusterMachineSnapshot {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isLocal: boolean;
  readonly reachable: boolean;
  readonly eligible: boolean;
  readonly ineligibleReason: string | null;
  readonly matchedProjectId: ProjectId | null;
  readonly matchedWorkspaceRoot: string | null;
  readonly score: number | null;
  readonly cpuCount: number | null;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number | null;
  readonly memoryTotalGb: number | null;
  readonly diskFreeGb: number | null;
  readonly pressure: ClusterMachinePressure | null;
  readonly activeRuns: number;
  readonly pendingReservations: number;
  readonly workspaceBusy: boolean;
}

export interface ClusterLoadInspection {
  readonly canonicalKey: string | null;
  readonly supportsWorktrees: boolean;
  readonly recommendedEnvironmentId: EnvironmentId | null;
  readonly machines: ReadonlyArray<ClusterMachineSnapshot>;
}

export interface SelectedPeerTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly label: string;
  readonly isLocal: boolean;
  readonly score: number | null;
  readonly reason: string;
}

export interface PeerLoadBalancerInput {
  readonly projectId?: ProjectId | undefined;
  readonly driverKind?: ProviderDriverKind | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
}

export class PeerLoadBalancer extends Context.Service<
  PeerLoadBalancer,
  {
    readonly inspectCluster: (
      scope: McpInvocationContext.McpInvocationScope,
      input?: PeerLoadBalancerInput,
    ) => Effect.Effect<ClusterLoadInspection>;
    readonly selectTarget: (
      scope: McpInvocationContext.McpInvocationScope,
      input?: PeerLoadBalancerInput,
    ) => Effect.Effect<SelectedPeerTarget>;
    readonly recordReservation: (
      environmentId: EnvironmentId,
      projectId?: ProjectId | null,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLoadBalancer") {}

interface ReservationEntry {
  readonly expiresAt: number;
  readonly projectId: ProjectId | null;
}

const roundTenths = (value: number) => Math.round(value * 10) / 10;
const roundScore = (value: number) => Math.round(value * 1000) / 1000;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function hasSeverePressure(pressure: ClusterMachinePressure | null): boolean {
  if (!pressure) return false;
  return pressure.memory === "severe" || pressure.cpu === "severe" || pressure.disk === "severe";
}

function hasElevatedPressure(pressure: ClusterMachinePressure | null): boolean {
  if (!pressure) return false;
  return (
    pressure.memory === "elevated" ||
    pressure.cpu === "elevated" ||
    pressure.io === "elevated" ||
    pressure.disk === "elevated"
  );
}

export function scoreClusterMachine(input: {
  readonly cpuCount: number;
  readonly cpuUsedPercent: number | null;
  readonly memoryAvailableGb: number;
  readonly memoryTotalGb: number;
  readonly pressure: ClusterMachinePressure | null;
  readonly activeRuns: number;
  readonly pendingReservations: number;
  readonly supportsWorktrees: boolean;
  readonly workspaceBusy: boolean;
}): { readonly score: number | null; readonly reason: string | null } {
  if (hasSeverePressure(input.pressure)) {
    return { score: null, reason: "Machine is under severe resource pressure." };
  }
  const cpuUtil = input.cpuUsedPercent === null ? 0.5 : clamp01(input.cpuUsedPercent / 100);
  if (cpuUtil >= OVERLOADED_CPU) {
    return { score: null, reason: "CPU is saturated (>= 95%)." };
  }
  const memShare =
    input.memoryTotalGb > 0 ? clamp01(input.memoryAvailableGb / input.memoryTotalGb) : 0;
  if (memShare <= LOW_MEMORY_SHARE) {
    return { score: null, reason: "Available memory is critically low (<= 5%)." };
  }
  const effectiveRuns = Math.max(0, input.activeRuns) + Math.max(0, input.pendingReservations);
  const baseScore = (Math.max(1, input.cpuCount) * (1 - cpuUtil) * memShare) / (1 + effectiveRuns);
  const pressureFactor = hasElevatedPressure(input.pressure) ? ELEVATED_PRESSURE_FACTOR : 1;
  const workspaceFactor =
    !input.supportsWorktrees && input.workspaceBusy ? NON_WORKTREE_BUSY_PENALTY : 1;
  return {
    score: roundScore(baseScore * pressureFactor * workspaceFactor),
    reason: null,
  };
}

function matchesRequestedProvider(
  providers: ReadonlyArray<{
    readonly providerInstanceId: ProviderInstanceId;
    readonly driverKind: ProviderDriverKind;
    readonly canRunChildTask?: boolean;
  }>,
  input?: PeerLoadBalancerInput,
): boolean {
  if (input?.providerInstanceId !== undefined) {
    const named = providers.find(
      (provider) => provider.providerInstanceId === input.providerInstanceId,
    );
    return named !== undefined && named.canRunChildTask !== false;
  }
  if (input?.driverKind !== undefined) {
    return providers.some(
      (provider) => provider.driverKind === input.driverKind && provider.canRunChildTask !== false,
    );
  }
  return true;
}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const hostResources = yield* HostResources.HostResources;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectionsOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const vcsRegistryOpt = yield* Effect.serviceOption(VcsDriverRegistry.VcsDriverRegistry);

  const reservations = new Map<EnvironmentId, Array<ReservationEntry>>();

  const pruneAndCount = (
    environmentId: EnvironmentId,
    now: number,
    projectId?: ProjectId | null,
  ) => {
    const entries = reservations.get(environmentId);
    if (!entries || entries.length === 0) {
      return { total: 0, forProject: 0 };
    }
    const active = entries.filter((entry) => entry.expiresAt > now);
    if (active.length === 0) {
      reservations.delete(environmentId);
      return { total: 0, forProject: 0 };
    }
    reservations.set(environmentId, active);
    const forProject =
      projectId == null ? 0 : active.filter((entry) => entry.projectId === projectId).length;
    return { total: active.length, forProject };
  };

  const recordReservation: PeerLoadBalancer["Service"]["recordReservation"] = Effect.fn(
    "PeerLoadBalancer.recordReservation",
  )(function* (environmentId, projectId) {
    const now = yield* Clock.currentTimeMillis;
    const current = (reservations.get(environmentId) ?? []).filter(
      (entry) => entry.expiresAt > now,
    );
    current.push({ expiresAt: now + RESERVATION_TTL_MS, projectId: projectId ?? null });
    reservations.set(environmentId, current);
  });

  const findMatchingRemoteProject = Effect.fnUntraced(function* (
    scope: McpInvocationContext.McpInvocationScope,
    environmentId: EnvironmentId,
    canonicalKey: string,
  ) {
    let cursor: number | null = 0;
    const matches: Array<{ readonly id: ProjectId; readonly workspaceRoot: string }> = [];
    while (cursor !== null) {
      const page: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
        yield* forwarding.call(scope, ProjectToolkit.tools.t3_project_list, environmentId, {
          cursor,
          limit: 100,
        });
      for (const project of page.projects) {
        if (project.repositoryIdentity?.canonicalKey === canonicalKey) {
          matches.push({ id: project.id, workspaceRoot: project.workspaceRoot });
        }
      }
      cursor = page.nextCursor;
    }
    return matches;
  });

  const inspectCluster: PeerLoadBalancer["Service"]["inspectCluster"] = Effect.fn(
    "PeerLoadBalancer.inspectCluster",
  )(function* (scope, input) {
    const now = yield* Clock.currentTimeMillis;
    const descriptor = yield* serverEnvironment.getDescriptor;
    const localProject =
      input?.projectId === undefined
        ? undefined
        : yield* projects.getById(input.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
    const canonicalKey =
      localProject === undefined
        ? null
        : ((yield* repositoryIdentities
            .resolve(localProject.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null)))?.canonicalKey ??
          localProject.repositoryIdentity?.canonicalKey ??
          null);

    let supportsWorktrees = true;
    if (localProject !== undefined && Option.isSome(vcsRegistryOpt)) {
      const vcsHandle = yield* vcsRegistryOpt.value
        .detect({ cwd: localProject.workspaceRoot })
        .pipe(Effect.orElseSucceed(() => null));
      if (vcsHandle !== null) {
        supportsWorktrees = vcsHandle.driver.definition.capabilities.supportsWorktrees;
      }
    }

    const [localSnapshot, localPressure, localProviders, localProjectRuns] = yield* Effect.all(
      [
        hostResources.read,
        hostResources.readPressure,
        providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => [])),
        localProject !== undefined && Option.isSome(projectionsOpt)
          ? projectionsOpt.value
              .countActiveRuns(localProject.id)
              .pipe(Effect.orElseSucceed(() => 0))
          : Effect.succeed(0),
      ],
      { concurrency: "unbounded" },
    );

    const localPressureSummary: ClusterMachinePressure = {
      memory: localPressure.memory,
      cpu: localPressure.cpu,
      io: localPressure.io,
      disk: localPressure.disk,
    };
    const localPending = pruneAndCount(descriptor.environmentId, now, localProject?.id);
    const localActiveRuns = localSnapshot.activeRuns ?? 0;
    const localCpuUsedPercent =
      localSnapshot.cpuUtilization === null ? null : Math.round(localSnapshot.cpuUtilization * 100);
    const localMemAvailGb = roundTenths(localSnapshot.availableMemoryBytes / GB);
    const localMemTotalGb = roundTenths(localSnapshot.totalMemoryBytes / GB);
    const localDiskFreeGb =
      localSnapshot.diskFreeBytes === null || localSnapshot.diskFreeBytes === undefined
        ? null
        : roundTenths(localSnapshot.diskFreeBytes / GB);
    const localWorkspaceBusy = localProjectRuns > 0 || localPending.forProject > 0;
    const localProviderMatches = matchesRequestedProvider(
      localProviders.map((provider) => ({
        providerInstanceId: provider.instanceId,
        driverKind: provider.driver,
        canRunChildTask: provider.status === "ready",
      })),
      input,
    );
    const localScored = localProviderMatches
      ? scoreClusterMachine({
          cpuCount: localSnapshot.cpuCount,
          cpuUsedPercent: localCpuUsedPercent,
          memoryAvailableGb: localMemAvailGb,
          memoryTotalGb: localMemTotalGb,
          pressure: localPressureSummary,
          activeRuns: localActiveRuns,
          pendingReservations: localPending.total,
          supportsWorktrees,
          workspaceBusy: localWorkspaceBusy,
        })
      : { score: null, reason: "Requested provider is unavailable locally." };

    const localMachine: ClusterMachineSnapshot = {
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      isLocal: true,
      reachable: true,
      eligible: localScored.score !== null,
      ineligibleReason: localScored.reason,
      matchedProjectId: localProject?.id ?? null,
      matchedWorkspaceRoot: localProject?.workspaceRoot ?? null,
      score: localScored.score,
      cpuCount: localSnapshot.cpuCount,
      cpuUsedPercent: localCpuUsedPercent,
      memoryAvailableGb: localMemAvailGb,
      memoryTotalGb: localMemTotalGb,
      diskFreeGb: localDiskFreeGb,
      pressure: localPressureSummary,
      activeRuns: localActiveRuns,
      pendingReservations: localPending.total,
      workspaceBusy: localWorkspaceBusy,
    };

    const peerList = yield* links.list.pipe(Effect.orElseSucceed(() => []));
    const peerMachines = yield* Effect.forEach(
      peerList,
      (link) =>
        Effect.gen(function* () {
          const baseUnavailable = (reason: string, reachable = false): ClusterMachineSnapshot => ({
            environmentId: link.environmentId,
            label: link.label,
            isLocal: false,
            reachable,
            eligible: false,
            ineligibleReason: reason,
            matchedProjectId: null,
            matchedWorkspaceRoot: null,
            score: null,
            cpuCount: null,
            cpuUsedPercent: null,
            memoryAvailableGb: null,
            memoryTotalGb: null,
            diskFreeGb: null,
            pressure: null,
            activeRuns: 0,
            pendingReservations: pruneAndCount(link.environmentId, now).total,
            workspaceBusy: false,
          });

          if (link.status !== "reachable") {
            return baseUnavailable(
              link.status === "expired" ? "Peer link expired." : "Peer is not answering.",
              false,
            );
          }
          if (link.access === "read-only") {
            return baseUnavailable("Peer link is read-only.", true);
          }

          const probed = yield* Effect.all(
            {
              env: forwarding.call(
                scope,
                EnvironmentToolkit.tools.t3_environment_read,
                link.environmentId,
                {},
              ),
              projects:
                canonicalKey === null
                  ? Effect.succeed<
                      ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>
                    >([])
                  : findMatchingRemoteProject(scope, link.environmentId, canonicalKey),
              capabilities:
                input?.driverKind !== undefined || input?.providerInstanceId !== undefined
                  ? forwarding.call(scope, RemoteCapabilitiesTool, link.environmentId, {})
                  : Effect.succeed(null),
            },
            { concurrency: "unbounded" },
          ).pipe(Effect.timeout(PEER_PROBE_TIMEOUT), Effect.result);

          if (probed._tag === "Failure") {
            return baseUnavailable("Peer probe timed out or failed.", false);
          }

          const { env, projects: matchedProjects, capabilities } = probed.success;
          const machine = env.machine;
          const matchedProject = matchedProjects.length === 1 ? matchedProjects[0]! : null;
          const peerPending = pruneAndCount(link.environmentId, now, matchedProject?.id);
          const activeRuns = machine?.activeRuns ?? 0;
          const workspaceBusy = peerPending.forProject > 0 || activeRuns > 0;

          if (!machine) {
            return baseUnavailable("Peer did not report machine telemetry.", true);
          }

          let ineligibleReason: string | null = null;
          if (canonicalKey !== null) {
            if (matchedProjects.length === 0) {
              ineligibleReason = `No project matches ${canonicalKey} on this machine.`;
            } else if (matchedProjects.length > 1) {
              ineligibleReason = `Multiple projects match ${canonicalKey} on this machine.`;
            }
          } else if (input?.projectId !== undefined) {
            ineligibleReason = "Local project has no shared repository identity to match on peers.";
          }

          if (
            ineligibleReason === null &&
            capabilities !== null &&
            !matchesRequestedProvider(capabilities.providers, input)
          ) {
            ineligibleReason = "Requested provider is unavailable on this machine.";
          }

          const scored =
            ineligibleReason !== null
              ? { score: null, reason: ineligibleReason }
              : scoreClusterMachine({
                  cpuCount: machine.cpuCount,
                  cpuUsedPercent: machine.cpuUsedPercent,
                  memoryAvailableGb: machine.memoryAvailableGb,
                  memoryTotalGb: machine.memoryTotalGb,
                  pressure: machine.pressure,
                  activeRuns,
                  pendingReservations: peerPending.total,
                  supportsWorktrees,
                  workspaceBusy,
                });

          return {
            environmentId: link.environmentId,
            label: link.label,
            isLocal: false,
            reachable: true,
            eligible: scored.score !== null,
            ineligibleReason: scored.reason,
            matchedProjectId: matchedProject?.id ?? null,
            matchedWorkspaceRoot: matchedProject?.workspaceRoot ?? null,
            score: scored.score,
            cpuCount: machine.cpuCount,
            cpuUsedPercent: machine.cpuUsedPercent,
            memoryAvailableGb: machine.memoryAvailableGb,
            memoryTotalGb: machine.memoryTotalGb,
            diskFreeGb: machine.diskFreeGb,
            pressure: machine.pressure,
            activeRuns,
            pendingReservations: peerPending.total,
            workspaceBusy,
          } satisfies ClusterMachineSnapshot;
        }),
      { concurrency: 8 },
    );

    const machines = [localMachine, ...peerMachines].toSorted((left, right) => {
      if (left.eligible !== right.eligible) return left.eligible ? -1 : 1;
      const scoreDiff = (right.score ?? -1) - (left.score ?? -1);
      if (scoreDiff !== 0) return scoreDiff;
      if (left.isLocal !== right.isLocal) return left.isLocal ? -1 : 1;
      return left.label.localeCompare(right.label);
    });

    const recommended = machines.find((machine) => machine.eligible) ?? null;
    return {
      canonicalKey,
      supportsWorktrees,
      recommendedEnvironmentId: recommended?.environmentId ?? null,
      machines,
    };
  });

  const selectTarget: PeerLoadBalancer["Service"]["selectTarget"] = Effect.fn(
    "PeerLoadBalancer.selectTarget",
  )(function* (scope, input) {
    const inspection = yield* inspectCluster(scope, input);
    const chosen =
      inspection.machines.find((machine) => machine.eligible) ??
      inspection.machines.find((machine) => machine.isLocal);
    if (!chosen) {
      const descriptor = yield* serverEnvironment.getDescriptor;
      return {
        environmentId: descriptor.environmentId,
        projectId: input?.projectId ?? null,
        label: descriptor.label,
        isLocal: true,
        score: null,
        reason: "Fell back to local machine.",
      };
    }
    yield* recordReservation(chosen.environmentId, chosen.matchedProjectId);
    const reason = chosen.eligible
      ? `Selected ${chosen.label} (score ${chosen.score}, activeRuns=${chosen.activeRuns}, pending=${chosen.pendingReservations}).`
      : `All peers unavailable or overloaded; running on local ${chosen.label}.`;
    return {
      environmentId: chosen.environmentId,
      projectId: chosen.matchedProjectId,
      label: chosen.label,
      isLocal: chosen.isLocal,
      score: chosen.score,
      reason,
    };
  });

  return PeerLoadBalancer.of({ inspectCluster, selectTarget, recordReservation });
});

export const layer = Layer.effect(PeerLoadBalancer, make);
