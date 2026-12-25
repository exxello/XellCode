import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import {
  CALM_HOST_PRESSURE,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerLoadBalancer from "./PeerLoadBalancer.ts";

const CANONICAL_P4_KEY = "perforce/p4.studio.local:1666/game";
const LOCAL_ENV_ID = EnvironmentId.make("env-pc-1");
const PC2_ENV_ID = EnvironmentId.make("env-pc-2");
const PC3_ENV_ID = EnvironmentId.make("env-pc-3");
const LOCAL_PROJECT_ID = ProjectId.make("project-pc1-game");
const PC2_PROJECT_ID = ProjectId.make("project-pc2-game");
const PC3_PROJECT_ID = ProjectId.make("project-pc3-game");

const testScope: McpInvocationContext.McpInvocationScope = {
  environmentId: LOCAL_ENV_ID,
  requestNamespace: "test:lb",
  thread: undefined,
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const makeDescriptor = (id: EnvironmentId, label: string): ExecutionEnvironmentDescriptor => ({
  environmentId: id,
  label,
  platform: { os: "windows", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: { repositoryIdentity: true },
});

const makeLocalProject = (workspaceRoot: string): Project => ({
  id: LOCAL_PROJECT_ID,
  title: "Game",
  workspaceRoot,
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

interface MockPeerState {
  readonly link: PeerLinkSummary;
  readonly machine?: {
    readonly pressure: {
      readonly memory: "none" | "elevated" | "severe";
      readonly cpu: "none" | "elevated" | "severe";
      readonly io: "none" | "elevated" | "severe";
      readonly disk: "none" | "elevated" | "severe";
    };
    readonly cpuCount: number;
    readonly cpuUsedPercent: number | null;
    readonly memoryAvailableGb: number;
    readonly memoryTotalGb: number;
    readonly diskFreeGb: number | null;
    readonly activeRuns?: number;
  };
  readonly projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
    readonly repositoryIdentity?: { readonly canonicalKey: string } | null;
  }>;
  readonly failProbe?: boolean;
}

const makeLink = (
  environmentId: EnvironmentId,
  label: string,
  status: PeerLinkSummary["status"] = "reachable",
  access: PeerLinkSummary["access"] = "auto",
): PeerLinkSummary => ({
  environmentId,
  label,
  urls: [`http://${label.toLowerCase()}.ts.net:3773`],
  access,
  status,
  linkedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2027-10-01T00:00:00.000Z"),
  lastReachedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
  lastError: null,
});

function makeTestLayer(options: {
  readonly localHost: HostResourcesSnapshot;
  readonly peers: ReadonlyArray<MockPeerState>;
  readonly supportsWorktrees?: boolean;
}) {
  const peerMap = new Map(options.peers.map((peer) => [peer.link.environmentId, peer]));
  const localProject = makeLocalProject("D:\\P4\\Game");
  const fakePerforceDriver = {
    definition: {
      kind: "perforce",
      label: "Perforce",
      description: "",
      defaultEnabled: true,
      capabilities: {
        supportsBranches: true,
        supportsWorktrees: options.supportsWorktrees ?? false,
        supportsCommit: true,
        supportsPush: true,
        supportsPull: true,
        supportsDiff: true,
        supportsCheckpoints: true,
        supportsFileLocks: true,
        supportsShelves: true,
      },
      terminology: {
        branch: "Stream",
        commit: "Submit",
        pull: "Sync",
        push: "Shelve",
        worktree: "Workspace",
      },
    },
  } as unknown as VcsDriverRegistry.VcsDriverHandle["driver"];
  const fakeHandle: VcsDriverRegistry.VcsDriverHandle = {
    kind: "perforce",
    repository: {
      kind: "perforce",
      rootPath: "D:\\P4\\Game",
      metadataPath: null,
      freshness: {
        source: "live-local",
        observedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
        expiresAt: Option.none(),
      },
    },
    driver: fakePerforceDriver,
  };

  const forwardingStub: Pick<PeerForwarding.PeerForwarding["Service"], "call"> = {
    call: (_scope, tool, environmentId) => {
      const peer = peerMap.get(environmentId);
      if (!peer || peer.failProbe) {
        return Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "unreachable" }),
        );
      }
      if (tool.name === "t3_environment_read") {
        return Effect.succeed({
          environmentId,
          label: peer.link.label,
          serverVersion: "1.0.0",
          platform: { os: "windows", arch: "x64" },
          preferences: {},
          ...(peer.machine ? { machine: peer.machine } : {}),
        } as never);
      }
      if (tool.name === "t3_project_list") {
        return Effect.succeed({
          projects: peer.projects,
          nextCursor: null,
        } as never);
      }
      return Effect.succeed({ providers: [], features: {} } as never);
    },
  };

  const projectStub: Pick<ProjectService.ProjectService["Service"], "getById"> = {
    getById: (id) =>
      Effect.succeed(id === LOCAL_PROJECT_ID ? Option.some(localProject) : Option.none()),
  };

  return PeerLoadBalancer.layer.pipe(
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(LOCAL_ENV_ID),
        getDescriptor: Effect.succeed(makeDescriptor(LOCAL_ENV_ID, "PC-1")),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HostResources.HostResources,
        HostResources.HostResources.of({
          read: Effect.succeed(options.localHost),
          pressure: Stream.empty,
          readPressure: Effect.succeed(CALM_HOST_PRESSURE),
        }),
      ),
    ),
    Layer.provide(
      Layer.succeed(PeerLinks.PeerLinks, {
        list: Effect.succeed(options.peers.map((peer) => peer.link)),
      } as unknown as PeerLinks.PeerLinks["Service"]),
    ),
    Layer.provide(
      Layer.succeed(
        PeerForwarding.PeerForwarding,
        forwardingStub as unknown as PeerForwarding.PeerForwarding["Service"],
      ),
    ),
    Layer.provide(
      Layer.succeed(
        ProjectService.ProjectService,
        projectStub as unknown as ProjectService.ProjectService["Service"],
      ),
    ),
    Layer.provide(
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () =>
          Effect.succeed({
            canonicalKey: CANONICAL_P4_KEY,
            locator: {
              source: "git-remote",
              remoteName: "perforce",
              remoteUrl: "p4://p4.studio.local:1666/game",
            },
            rootPath: "D:\\P4\\Game",
            displayName: "//Game",
          }),
      }),
    ),
    Layer.provide(ProviderRegistry.layerEmpty),
    Layer.provide(
      Layer.succeed(
        VcsDriverRegistry.VcsDriverRegistry,
        VcsDriverRegistry.VcsDriverRegistry.of({
          listPlugins: () => Effect.succeed([]),
          isEnabled: () => Effect.succeed(true),
          resolveDefaultProvisioningKind: () => Effect.succeed("perforce"),
          detect: () => Effect.succeed(fakeHandle),
          resolve: () => Effect.succeed(fakeHandle),
          get: () => Effect.succeed(fakePerforceDriver),
          metadataDirNames: Effect.succeed([]),
          reloadExternalPlugins: Effect.void,
          invalidateCache: Effect.void,
        }),
      ),
    ),
  );
}

describe("PeerLoadBalancer", () => {
  it("penalizes active runs, elevated pressure, and busy non-worktree Perforce workspaces", () => {
    const idle = PeerLoadBalancer.scoreClusterMachine({
      cpuCount: 16,
      cpuUsedPercent: 20,
      memoryAvailableGb: 24,
      memoryTotalGb: 32,
      pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
      activeRuns: 0,
      pendingReservations: 0,
      supportsWorktrees: false,
      workspaceBusy: false,
    });
    const busySameMachine = PeerLoadBalancer.scoreClusterMachine({
      cpuCount: 16,
      cpuUsedPercent: 20,
      memoryAvailableGb: 24,
      memoryTotalGb: 32,
      pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
      activeRuns: 1,
      pendingReservations: 0,
      supportsWorktrees: false,
      workspaceBusy: true,
    });
    const severe = PeerLoadBalancer.scoreClusterMachine({
      cpuCount: 16,
      cpuUsedPercent: 20,
      memoryAvailableGb: 24,
      memoryTotalGb: 32,
      pressure: { memory: "severe", cpu: "none", io: "none", disk: "none" },
      activeRuns: 0,
      pendingReservations: 0,
      supportsWorktrees: false,
      workspaceBusy: false,
    });

    assert.isNotNull(idle.score);
    assert.isNotNull(busySameMachine.score);
    assert.isAbove(idle.score!, busySameMachine.score! * 5);
    assert.isNull(severe.score);
  });

  it.effect(
    "spreads a burst of 3 parallel Perforce tasks across PC-1, PC-2, and PC-3 with different local paths",
    () =>
      Effect.gen(function* () {
        const balancer = yield* PeerLoadBalancer.PeerLoadBalancer;

        const pick1 = yield* balancer.selectTarget(testScope, { projectId: LOCAL_PROJECT_ID });
        const pick2 = yield* balancer.selectTarget(testScope, { projectId: LOCAL_PROJECT_ID });
        const pick3 = yield* balancer.selectTarget(testScope, { projectId: LOCAL_PROJECT_ID });

        // PC-1 already has activeRuns=1 (parent turn), while PC-2 and PC-3 are idle.
        assert.equal(pick1.environmentId, PC2_ENV_ID);
        assert.equal(pick1.projectId, PC2_PROJECT_ID);
        assert.isFalse(pick1.isLocal);

        assert.equal(pick2.environmentId, PC3_ENV_ID);
        assert.equal(pick2.projectId, PC3_PROJECT_ID);
        assert.isFalse(pick2.isLocal);

        // On the 3rd burst task, PC-2 & PC-3 each have 1 pending reservation and PC-1 has 1 active run;
        // PC-1 has more cores (16 vs 12/8) so it now receives the 3rd task.
        assert.equal(pick3.environmentId, LOCAL_ENV_ID);
        assert.equal(pick3.projectId, LOCAL_PROJECT_ID);
        assert.isTrue(pick3.isLocal);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            localHost: {
              sampledAt: 1_000,
              cpuUtilization: 0.25,
              cpuCount: 16,
              availableMemoryBytes: 48 * 1e9,
              totalMemoryBytes: 64 * 1e9,
              diskFreeBytes: 200 * 1e9,
              diskTotalBytes: 1000 * 1e9,
              activeRuns: 1,
            },
            peers: [
              {
                link: makeLink(PC2_ENV_ID, "PC-2"),
                machine: {
                  pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
                  cpuCount: 12,
                  cpuUsedPercent: 15,
                  memoryAvailableGb: 24,
                  memoryTotalGb: 32,
                  diskFreeGb: 300,
                  activeRuns: 0,
                },
                projects: [
                  {
                    id: PC2_PROJECT_ID,
                    title: "Game",
                    workspaceRoot: "E:\\Work\\Game",
                    repositoryIdentity: { canonicalKey: CANONICAL_P4_KEY },
                  },
                ],
              },
              {
                link: makeLink(PC3_ENV_ID, "PC-3"),
                machine: {
                  pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
                  cpuCount: 8,
                  cpuUsedPercent: 10,
                  memoryAvailableGb: 24,
                  memoryTotalGb: 32,
                  diskFreeGb: 500,
                  activeRuns: 0,
                },
                projects: [
                  {
                    id: PC3_PROJECT_ID,
                    title: "Game",
                    workspaceRoot: "/home/dev/p4/game",
                    repositoryIdentity: { canonicalKey: CANONICAL_P4_KEY },
                  },
                ],
              },
            ],
          }),
        ),
      ),
  );

  it.effect("skips overloaded or unreachable peers and falls back cleanly to local PC", () =>
    Effect.gen(function* () {
      const balancer = yield* PeerLoadBalancer.PeerLoadBalancer;
      const inspection = yield* balancer.inspectCluster(testScope, { projectId: LOCAL_PROJECT_ID });

      const pc2 = inspection.machines.find((m) => m.environmentId === PC2_ENV_ID);
      const pc3 = inspection.machines.find((m) => m.environmentId === PC3_ENV_ID);
      assert.isFalse(pc2?.eligible);
      assert.isFalse(pc3?.eligible);
      assert.equal(inspection.recommendedEnvironmentId, LOCAL_ENV_ID);

      const selected = yield* balancer.selectTarget(testScope, { projectId: LOCAL_PROJECT_ID });
      assert.isTrue(selected.isLocal);
      assert.equal(selected.environmentId, LOCAL_ENV_ID);
    }).pipe(
      Effect.provide(
        makeTestLayer({
          localHost: {
            sampledAt: 1_000,
            cpuUtilization: 0.4,
            cpuCount: 8,
            availableMemoryBytes: 16 * 1e9,
            totalMemoryBytes: 32 * 1e9,
            diskFreeBytes: 100 * 1e9,
            diskTotalBytes: 500 * 1e9,
            activeRuns: 0,
          },
          peers: [
            {
              link: makeLink(PC2_ENV_ID, "PC-2", "reachable"),
              machine: {
                pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
                cpuCount: 32,
                cpuUsedPercent: 98,
                memoryAvailableGb: 60,
                memoryTotalGb: 64,
                diskFreeGb: 500,
                activeRuns: 0,
              },
              projects: [
                {
                  id: PC2_PROJECT_ID,
                  title: "Game",
                  workspaceRoot: "E:\\Work\\Game",
                  repositoryIdentity: { canonicalKey: CANONICAL_P4_KEY },
                },
              ],
            },
            {
              link: makeLink(PC3_ENV_ID, "PC-3", "unreachable"),
              projects: [],
            },
          ],
        }),
      ),
    ),
  );
});
