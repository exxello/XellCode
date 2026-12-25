import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as VcsDriverRegistry from "./VcsDriverRegistry.ts";
import * as VcsProcess from "./VcsProcess.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";
import * as VcsProvisioningService from "./VcsProvisioningService.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const normalizeGitArgs = (args: ReadonlyArray<string>): ReadonlyArray<string> =>
  args[0] === "-C" && args.length >= 2 ? args.slice(2) : args;

const DETECT_COMMAND = "rev-parse --is-inside-work-tree --show-toplevel --git-common-dir";

describe("VcsDriverRegistry", () => {
  const makeDiskBackedLayer = (options: {
    readonly rootDir: string;
    readonly baseDir?: string;
    readonly calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }>;
    readonly settings?: Partial<ServerSettings>;
    readonly projects?: ReadonlyArray<{ readonly id: ProjectId; readonly workspaceRoot: string }>;
  }) => {
    const sqlite = SqlitePersistence.layerMemory;
    const projectStoreLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        if (!options.projects || options.projects.length === 0) return;
        const projects = yield* ProjectStore.ProjectStoreV2;
        for (const [index, proj] of options.projects.entries()) {
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: proj.id,
            sequence: 1,
            eventId: EventId.make(`event-vcs-reg-project-${index}`),
            type: "project.created",
            occurredAt: "2026-01-01T00:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId: proj.id,
              title: `Project ${index}`,
              workspaceRoot: proj.workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          });
        }
      }),
    ).pipe(Layer.provideMerge(ProjectStore.layer), Layer.provide(sqlite));

    const serverConfigLayer = options.baseDir
      ? ServerConfig.layerTest(options.rootDir, options.baseDir)
      : ServerConfig.layerTest(options.rootDir, { prefix: "t3-vcs-reg-config-" });

    const processLayer = Layer.effect(
      VcsProcess.VcsProcess,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        return VcsProcess.VcsProcess.of({
          run: (input) =>
            Effect.gen(function* () {
              options.calls.push({ command: input.command, args: input.args });
              if (input.command === "lore") {
                if (input.args.includes("init")) {
                  yield* fs.makeDirectory(path.join(input.cwd, ".lore"), { recursive: true });
                }
                return processOutput(
                  `${JSON.stringify({ tagName: "complete", data: { status: "ok" } })}\n`,
                );
              }
              const command = normalizeGitArgs(input.args).join(" ");
              let repoDir: string | null = input.cwd;
              while (repoDir !== null && !(yield* fs.exists(path.join(repoDir, ".git")))) {
                repoDir = repoDir === options.rootDir ? null : path.dirname(repoDir);
              }
              if (repoDir === null) {
                return {
                  ...processOutput(""),
                  exitCode: ChildProcessSpawner.ExitCode(128),
                  stderr: "fatal: not a git repository",
                };
              }
              if (command === DETECT_COMMAND) {
                return processOutput(
                  `true\n${repoDir}\n${path.relative(input.cwd, path.join(repoDir, ".git"))}\n`,
                );
              }
              return processOutput("");
            }).pipe(Effect.orDie),
        });
      }),
    );

    const registryLayer = VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProjectConfig.layer),
      Layer.provide(
        ServerSettingsModule.layerTest({ ...DEFAULT_SERVER_SETTINGS, ...options.settings }),
      ),
      Layer.provide(projectStoreLayer),
      Layer.provide(serverConfigLayer),
      Layer.provide(processLayer),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    return Layer.mergeAll(
      registryLayer,
      VcsProvisioningService.layer.pipe(Layer.provide(registryLayer)),
    );
  };

  it.effect(
    "disables Git by default (spawning zero git processes) and enables Lore by default",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-defaults-" });
        const gitRepoDir = path.join(rootDir, "git-project");
        const loreRepoDir = path.join(rootDir, "lore-project");
        yield* fs.makeDirectory(path.join(gitRepoDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(path.join(loreRepoDir, ".lore"), { recursive: true });
        const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

        yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          const plugins = yield* registry.listPlugins();
          const lorePlugin = plugins.find((p) => p.kind === "lore");
          const gitPlugin = plugins.find((p) => p.kind === "git");
          assert.equal(lorePlugin?.enabled, true);
          assert.equal(gitPlugin?.enabled, false);

          // Git repo is ignored when Git plugin is disabled, and zero git commands run.
          assert.equal(yield* registry.detect({ cwd: gitRepoDir }), null);
          assert.equal(calls.filter((call) => call.command === "git").length, 0);

          // Lore repo is detected by default.
          const loreHandle = yield* registry.detect({ cwd: loreRepoDir });
          assert.equal(loreHandle?.kind, "lore");
          assert.equal(loreHandle?.repository.rootPath, loreRepoDir);
        }).pipe(Effect.provide(makeDiskBackedLayer({ rootDir, calls })));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "detects a Git repository created after a negative lookup when the Git plugin is enabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-registry-" });
        const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

        yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          assert.equal(yield* registry.detect({ cwd: repoDir }), null);

          yield* fs.makeDirectory(path.join(repoDir, ".git"));

          const [preparation, foreground] = yield* Effect.all(
            [
              registry
                .detect({ cwd: repoDir })
                .pipe(Effect.provideService(VcsProcess.CheckpointPreparation, true)),
              registry.detect({ cwd: repoDir, requestedKind: "git" }),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(preparation?.repository.rootPath, repoDir);
          assert.equal(foreground?.repository.rootPath, repoDir);
          assert.equal((yield* registry.resolve({ cwd: repoDir })).repository.rootPath, repoDir);
          assert.equal(
            calls.filter((call) => normalizeGitArgs(call.args).join(" ") === DETECT_COMMAND).length,
            3,
          );
        }).pipe(
          Effect.provide(
            makeDiskBackedLayer({
              rootDir: repoDir,
              calls,
              settings: { enabledVcsPlugins: { git: true } },
            }),
          ),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "enables Git per-project via projectSettingsOverrides or .t3code/vcs.json while keeping Git off globally",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-scoped-" });
        const projectGitDir = path.join(rootDir, "override-git");
        const configGitDir = path.join(rootDir, "config-git");
        const disabledGitDir = path.join(rootDir, "disabled-git");
        yield* fs.makeDirectory(path.join(projectGitDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(path.join(configGitDir, ".git"), { recursive: true });
        yield* fs.makeDirectory(path.join(configGitDir, ".t3code"), { recursive: true });
        yield* fs.writeFileString(
          path.join(configGitDir, ".t3code", "vcs.json"),
          JSON.stringify({ vcs: "git" }),
        );
        yield* fs.makeDirectory(path.join(disabledGitDir, ".git"), { recursive: true });

        const projectId = ProjectId.make("project-git-override");
        const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

        yield* Effect.gen(function* () {
          const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
          assert.equal(yield* registry.isEnabled("git"), false);
          assert.equal(yield* registry.isEnabled("git", projectGitDir), true);
          assert.equal(yield* registry.isEnabled("git", configGitDir), true);
          assert.equal(yield* registry.isEnabled("git", disabledGitDir), false);

          assert.equal((yield* registry.detect({ cwd: projectGitDir }))?.kind, "git");
          assert.equal((yield* registry.detect({ cwd: configGitDir }))?.kind, "git");
          assert.equal(yield* registry.detect({ cwd: disabledGitDir }), null);
        }).pipe(
          Effect.provide(
            makeDiskBackedLayer({
              rootDir,
              calls,
              projects: [{ id: projectId, workspaceRoot: projectGitDir }],
              settings: {
                enabledVcsPlugins: { git: false },
                projectSettingsOverrides: {
                  [projectId]: {
                    enabledVcsPlugins: { git: true },
                  },
                },
              },
            }),
          ),
        );
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("loads external ESM VCS plugins from <stateDir>/plugins/vcs and vcsPluginModules", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-ext-" });
      const baseDir = path.join(rootDir, "t3home");
      const pluginsDir = path.join(baseDir, "userdata", "plugins", "vcs");
      const customRepoDir = path.join(rootDir, "custom-repo");
      const moduleRepoDir = path.join(rootDir, "module-repo");
      yield* fs.makeDirectory(pluginsDir, { recursive: true });
      yield* fs.makeDirectory(path.join(customRepoDir, ".customvcs"), { recursive: true });
      yield* fs.makeDirectory(path.join(moduleRepoDir, ".modvcs"), { recursive: true });

      const makeWorkingPluginSource = (kind: string, label: string, marker: string) => `
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export default {
  apiVersion: 1,
  kind: ${JSON.stringify(kind)},
  definition: {
    kind: ${JSON.stringify(kind)},
    label: ${JSON.stringify(label)},
    description: "External test VCS plugin",
    defaultEnabled: true,
    installHint: "Test only",
    metadataDirNames: [${JSON.stringify(marker)}],
    ignoreFileNames: [],
    capabilities: {
      kind: ${JSON.stringify(kind)},
      label: ${JSON.stringify(label)},
      supportsBranches: true,
      supportsCommits: false,
      supportsPush: false,
      supportsPull: false,
      supportsWorktrees: false,
      supportsCheckpoints: false,
      supportsDiff: false,
      supportsFileLocks: false,
      supportsRemoteHosting: false,
      supportsChangeRequests: false,
      supportsHooks: false,
      terminology: {
        commit: "Commit",
        commits: "Commits",
        branch: "Branch",
        branches: "Branches",
        worktree: "Workspace",
        worktrees: "Workspaces",
        pull: "Sync",
        push: "Push",
      },
    },
  },
  hooks: {
    detectRepository: async (cwd) => {
      const markerPath = NodePath.join(cwd, ${JSON.stringify(marker)});
      if (!NodeFS.existsSync(markerPath)) return null;
      return { rootPath: cwd, metadataPath: markerPath };
    },
    statusDetailsLocal: async () => ({
      isRepo: true,
      hasOriginRemote: false,
      isDefaultBranch: true,
      branch: "trunk",
      upstreamRef: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
    }),
  },
};
`;

      const autoPluginPath = path.join(pluginsDir, "custom-vcs.mjs");
      const configuredPluginPath = path.join(rootDir, "configured-modvcs.mjs");
      yield* fs.writeFileString(
        autoPluginPath,
        makeWorkingPluginSource("custom-vcs", "Custom VCS", ".customvcs"),
      );
      yield* fs.writeFileString(
        configuredPluginPath,
        makeWorkingPluginSource("mod-vcs", "Module VCS", ".modvcs"),
      );

      const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
      yield* Effect.gen(function* () {
        const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
        const plugins = yield* registry.listPlugins();
        const autoEntry = plugins.find((p) => p.kind === "custom-vcs");
        const modEntry = plugins.find((p) => p.kind === "mod-vcs");
        assert.equal(autoEntry?.source, "external");
        assert.equal(autoEntry?.enabled, true);
        assert.equal(modEntry?.source, "external");
        assert.equal(modEntry?.enabled, true);

        const detectedAuto = yield* registry.detect({ cwd: customRepoDir });
        assert.equal(detectedAuto?.kind, "custom-vcs");
        assert.equal((yield* detectedAuto!.driver.status({ cwd: customRepoDir })).refName, "trunk");

        const detectedMod = yield* registry.detect({ cwd: moduleRepoDir });
        assert.equal(detectedMod?.kind, "mod-vcs");
      }).pipe(
        Effect.provide(
          makeDiskBackedLayer({
            rootDir,
            baseDir,
            calls,
            settings: { vcsPluginModules: [configuredPluginPath] },
          }),
        ),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "provisions new repositories with Lore by default and fails cleanly when all plugins are disabled",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-prov-" });
        const initDir = path.join(rootDir, "new-game");
        yield* fs.makeDirectory(initDir, { recursive: true });
        const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];

        yield* Effect.gen(function* () {
          const provisioning = yield* VcsProvisioningService.VcsProvisioningService;
          yield* provisioning.initRepository({ cwd: initDir });
          assert.isTrue(calls.some((call) => call.command === "lore"));
          assert.isFalse(calls.some((call) => call.command === "git"));
        }).pipe(Effect.provide(makeDiskBackedLayer({ rootDir, calls })));

        const disabledExit = yield* Effect.gen(function* () {
          const provisioning = yield* VcsProvisioningService.VcsProvisioningService;
          return yield* provisioning.initRepository({ cwd: initDir });
        }).pipe(
          Effect.provide(
            makeDiskBackedLayer({
              rootDir,
              calls,
              settings: { enabledVcsPlugins: { lore: false, git: false } },
            }),
          ),
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(disabledExit));
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
