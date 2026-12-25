import type {
  SourceControlDiscoveryResult,
  VcsDiscoveryItem,
} from "@t3tools/contracts/sourceControl";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { refreshPathFromLoginShell } from "../os-jank.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  detailFromCause,
  failedProbeHint,
  firstNonEmptyLine,
  isExecutableOnPath,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

export class SourceControlDiscovery extends Context.Service<
  SourceControlDiscovery,
  {
    readonly discover: Effect.Effect<SourceControlDiscoveryResult>;
  }
>()("t3/sourceControl/SourceControlDiscovery") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const process = yield* VcsProcess.VcsProcess;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // Discovery re-reads the login shell so a tool installed since launch
  // resolves here and in every later spawn.
  const refreshPath = yield* refreshPathFromLoginShell().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.cachedWithTTL(Duration.seconds(10)),
  );

  const probeVcsPlugin = Effect.fn("SourceControlDiscovery.probeVcsPlugin")(function* (
    plugin: VcsDriverRegistry.RegisteredVcsPluginInfo,
  ) {
    const def = plugin.definition;
    const base = {
      kind: def.kind,
      label: def.label,
      ...(def.executable ? { executable: def.executable } : {}),
      implemented: true,
      enabled: plugin.enabled,
      defaultEnabled: def.defaultEnabled,
      description: def.description,
      source: plugin.source,
      capabilities: def.capabilities,
    };

    if (!def.executable) {
      return {
        ...base,
        status: "available",
        version: Option.none<string>(),
        installHint: def.installHint,
        detail: Option.none<string>(),
      } satisfies VcsDiscoveryItem;
    }

    const executable = def.executable;
    const versionArgs = def.versionArgs ?? ["--version"];
    const found = yield* isExecutableOnPath(executable);
    if (!found) {
      return {
        ...base,
        status: "missing",
        version: Option.none<string>(),
        installHint: def.installHint,
        detail: Option.none<string>(),
      } satisfies VcsDiscoveryItem;
    }

    return yield* process
      .run({
        operation: "source-control.discovery.probe",
        command: executable,
        args: versionArgs,
        cwd: config.cwd,
        timeoutMs: 5_000,
        maxOutputBytes: 8_000,
        appendTruncationMarker: true,
      })
      .pipe(
        Effect.map((result): VcsDiscoveryItem => ({
          ...base,
          status: "available",
          version: Option.orElse(firstNonEmptyLine(result.stdout), () =>
            firstNonEmptyLine(result.stderr),
          ),
          installHint: def.installHint,
          detail: Option.none<string>(),
        })),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            const installHint = yield* failedProbeHint(
              { executable, versionArgs, installHint: def.installHint },
              cause,
            );
            return {
              ...base,
              status: "missing",
              version: Option.none<string>(),
              installHint,
              detail: detailFromCause(cause),
            } satisfies VcsDiscoveryItem;
          }),
        ),
      );
  });

  return SourceControlDiscovery.of({
    discover: Effect.andThen(
      refreshPath,
      Effect.gen(function* () {
        const plugins = yield* vcsRegistry.listPlugins();
        return yield* Effect.all(
          {
            versionControlSystems: Effect.forEach(plugins, probeVcsPlugin, {
              concurrency: "unbounded",
            }),
            sourceControlProviders: sourceControlProviders.discover,
          },
          { concurrency: "unbounded" },
        );
      }),
    ),
  });
});

export const layer = Layer.effect(SourceControlDiscovery, make);
