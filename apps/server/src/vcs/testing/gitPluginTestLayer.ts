import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { VcsUnsupportedOperationError } from "@t3tools/contracts/vcs";
import * as GitVcsDriver from "@t3tools/vcs-git/server/GitVcsDriver";
import { wrapGitVcsDriverCore, type GitVcsBaseShape } from "@t3tools/vcs-git/server/plugin";
import { gitVcsDefinition } from "@t3tools/vcs-git/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSettingsModule from "../../serverSettings.ts";
import * as ServerVcsHost from "../ServerVcsHost.ts";
import * as VcsDriverRegistry from "../VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../VcsProjectConfig.ts";

/**
 * Provides the standalone `@t3tools/vcs-git` driver backed by `ServerVcsHost`.
 * Used by tests that run real Git setup commands or wrap a Git driver instance.
 */
export const layerGitVcsDriver = GitVcsDriver.layer.pipe(Layer.provide(ServerVcsHost.layer));

/**
 * Provides `VcsDriverRegistry` with the optional Git plugin explicitly enabled in test settings.
 */
export const layerVcsDriverRegistryWithGit = (settingsOverrides: Partial<ServerSettings> = {}) =>
  Layer.fresh(VcsDriverRegistry.layer).pipe(
    Layer.provide(VcsProjectConfig.layer),
    Layer.provide(
      ServerSettingsModule.layerTest({
        ...DEFAULT_SERVER_SETTINGS,
        ...settingsOverrides,
        enabledVcsPlugins: {
          git: true,
          ...settingsOverrides.enabledVcsPlugins,
        },
      }),
    ),
  );

/**
 * Wraps a custom or stubbed `GitVcsDriver` service instance as a `VcsDriverRegistry`
 * so tests that inject a fake/spied Git driver work seamlessly through the plugin registry.
 */
export function makeVcsDriverRegistryFromGitDriver(
  core: GitVcsDriver.GitVcsDriver["Service"],
  baseOverride?: GitVcsBaseShape,
): VcsDriverRegistry.VcsDriverRegistry["Service"] {
  const driver = wrapGitVcsDriverCore(core, baseOverride);
  const pluginInfo: VcsDriverRegistry.RegisteredVcsPluginInfo = {
    kind: "git",
    definition: gitVcsDefinition,
    source: "builtin",
    enabled: true,
  };

  const detect: VcsDriverRegistry.VcsDriverRegistry["Service"]["detect"] = Effect.fn(
    "TestVcsDriverRegistry.detect",
  )(function* (input) {
    if (input.requestedKind && input.requestedKind !== "auto" && input.requestedKind !== "git") {
      return null;
    }
    if (baseOverride) {
      const repository = yield* driver.detectRepository(input.cwd);
      if (!repository) return null;
      return { kind: "git", repository, driver };
    }
    return {
      kind: "git",
      repository: {
        kind: "git",
        rootPath: input.cwd,
        metadataPath: null,
        freshness: {
          source: "live-local" as const,
          observedAt: yield* DateTime.now,
          expiresAt: Option.none(),
        },
      },
      driver,
    };
  });

  return VcsDriverRegistry.VcsDriverRegistry.of({
    get: (kind) =>
      kind === "git"
        ? Effect.succeed(driver)
        : Effect.fail(
            new VcsUnsupportedOperationError({
              operation: "TestVcsDriverRegistry.get",
              kind,
              detail: `Only the git plugin is registered in this test stub.`,
            }),
          ),
    detect,
    resolve: Effect.fn("TestVcsDriverRegistry.resolve")(function* (input) {
      const detected = yield* detect(input);
      if (detected) return detected;
      return yield* new VcsUnsupportedOperationError({
        operation: "TestVcsDriverRegistry.resolve",
        kind: "git",
        detail: `No Git repository detected at ${input.cwd}.`,
      });
    }),
    isEnabled: (kind) => Effect.succeed(kind === "git"),
    listPlugins: () => Effect.succeed([pluginInfo]),
    metadataDirNames: Effect.succeed([".git"]),
    resolveDefaultProvisioningKind: () => Effect.succeed("git"),
    reloadExternalPlugins: Effect.void,
    invalidateCache: Effect.void,
  });
}

export const layerVcsDriverRegistryFromGitDriver = (core: GitVcsDriver.GitVcsDriver["Service"]) =>
  Layer.succeed(VcsDriverRegistry.VcsDriverRegistry, makeVcsDriverRegistryFromGitDriver(core));
