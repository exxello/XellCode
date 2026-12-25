import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsHost } from "@t3tools/vcs-core/server/VcsHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import * as ServerSettings from "../serverSettings.ts";
import { runRemovalWorker } from "../workspace/worktreeRemovalWorker.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import * as VcsProcess from "./VcsProcess.ts";

/** @public */
export const make = Effect.gen(function* () {
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const configOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const isServerInternalPath = Option.isSome(configOpt)
    ? yield* makeIsServerInternalPath.pipe(
        Effect.provideService(ServerConfig.ServerConfig, configOpt.value),
      )
    : () => Effect.succeed(false);

  const fallbackBaseDir = path.join(homeDirectory, ".t3");
  const config = Option.match(configOpt, {
    onSome: (cfg) => ({
      cwd: cfg.cwd,
      baseDir: cfg.baseDir,
      stateDir: cfg.stateDir,
      secretsDir: cfg.secretsDir,
      worktreesDir: cfg.worktreesDir,
      worktreeCheckoutCacheDir: cfg.worktreeCheckoutCacheDir,
    }),
    onNone: () => ({
      cwd: process.cwd(),
      baseDir: fallbackBaseDir,
      stateDir: path.join(fallbackBaseDir, "userdata"),
      secretsDir: path.join(fallbackBaseDir, "userdata", "secrets"),
      worktreesDir: path.join(fallbackBaseDir, "worktrees"),
      worktreeCheckoutCacheDir: path.join(fallbackBaseDir, "userdata", "worktree-checkout-cache"),
    }),
  });

  return VcsHost.of({
    process: {
      run: (input) => vcsProcess.run(input),
    },
    config,
    settings: {
      get: Option.match(settingsOpt, {
        onSome: (service) =>
          service.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS)),
        onNone: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
    },
    isServerInternalPath,
    resolveWorktreesDirectory: (setting) =>
      resolveWorktreesDirectory(setting, config.worktreesDir, path, homeDirectory),
    recordCommandMetric: Effect.fn("VcsHost.recordCommandMetric")(function* <A, E, R>(
      operation: string,
      effect: Effect.Effect<A, E, R>,
    ) {
      return yield* effect.pipe(
        withMetrics({
          counter: gitCommandsTotal,
          timer: gitCommandDuration,
          attributes: { operation },
        }),
      );
    }),
    runRemovalWorker: Effect.fn("VcsHost.runRemovalWorker")(function* (
      args: ReadonlyArray<string>,
      stdin?: string,
    ) {
      return yield* runRemovalWorker(args, stdin).pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.catch((error) => Effect.succeed(error.message)),
      );
    }),
    fileSystem,
    path,
    platform,
    homeDirectory,
    env: process.env,
  });
});

export const layer = Layer.effect(VcsHost, make);
