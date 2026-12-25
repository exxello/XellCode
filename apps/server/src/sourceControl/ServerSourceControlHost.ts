import { GitCommandError } from "@t3tools/contracts/git";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import type {
  VcsDriverError,
  VcsDriverInstance,
  VcsRemoteHostOps,
} from "@t3tools/vcs-core/server/VcsDriver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveSourceControlHostSecrets } from "./sourceControlHostSecrets.ts";

const toGitCommandError = (
  operation: string,
  cwd: string,
  error: VcsDriverError,
): GitCommandError =>
  error._tag === "GitCommandError"
    ? error
    : new GitCommandError({
        operation,
        command: "vcs",
        cwd,
        detail: error.message,
        cause: error,
      });

export const layer = Layer.effect(
  SourceControlHost.SourceControlHost,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const process = yield* VcsProcess.VcsProcess;
    const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const secrets = yield* SecretResolver.SecretResolver;

    const withRemoteHostOps = <A>(
      operation: string,
      cwd: string,
      run: (ops: VcsRemoteHostOps, driver: VcsDriverInstance) => Effect.Effect<A, VcsDriverError>,
    ): Effect.Effect<A, GitCommandError> =>
      vcsRegistry.resolve({ cwd }).pipe(
        Effect.flatMap((handle) => {
          if (!handle.driver.capabilities.supportsRemoteHosting || !handle.driver.remoteHostOps) {
            return Effect.fail(
              new GitCommandError({
                operation,
                command: "vcs-remote-host",
                cwd,
                detail: `${handle.driver.definition.label} does not support remote change-request hosting.`,
              }),
            );
          }
          return run(handle.driver.remoteHostOps, handle.driver);
        }),
        Effect.mapError((error) => toGitCommandError(operation, cwd, error)),
      );

    return SourceControlHost.SourceControlHost.of({
      settings: {
        get: serverSettings.getSettings,
        getWithSecrets: (kind) =>
          serverSettings.getSettings.pipe(
            Effect.flatMap((settings) =>
              resolveSourceControlHostSecrets(secrets, settings.sourceControlHosts, kind).pipe(
                Effect.map((sourceControlHosts) =>
                  sourceControlHosts === settings.sourceControlHosts
                    ? settings
                    : { ...settings, sourceControlHosts },
                ),
              ),
            ),
          ),
        update: serverSettings.updateSettings,
      },
      process: { run: process.run },
      git: {
        execute: (input) =>
          withRemoteHostOps(input.operation, input.cwd, (ops) => ops.execute(input)),
        resolveCommit: (input) =>
          withRemoteHostOps("SourceControlHost.resolveCommit", input.cwd, (ops) =>
            ops.resolveCommit(input),
          ),
        remotes: (cwd) =>
          vcsRegistry.resolve({ cwd }).pipe(Effect.map((handle) => handle.driver.listRemotes(cwd))),
        readConfigValue: (cwd, key) =>
          withRemoteHostOps("SourceControlHost.readConfigValue", cwd, (ops) =>
            ops.readConfigValue(cwd, key),
          ),
        resolvePrimaryRemoteName: (cwd) =>
          withRemoteHostOps("SourceControlHost.resolvePrimaryRemoteName", cwd, (ops) =>
            ops.resolvePrimaryRemoteName(cwd),
          ),
        ensureRemote: (input) =>
          withRemoteHostOps("SourceControlHost.ensureRemote", input.cwd, (ops) =>
            ops.ensureRemote(input),
          ),
        listLocalBranchNames: (cwd) =>
          withRemoteHostOps("SourceControlHost.listLocalBranchNames", cwd, (_ops, driver) =>
            driver.listLocalBranchNames(cwd),
          ),
        fetchRemoteBranch: (input) =>
          withRemoteHostOps("SourceControlHost.fetchRemoteBranch", input.cwd, (ops) =>
            ops.fetchRemoteBranch(input),
          ),
        fetchRemoteTrackingBranch: (input) =>
          withRemoteHostOps("SourceControlHost.fetchRemoteTrackingBranch", input.cwd, (ops) =>
            ops.fetchRemoteTrackingBranch(input),
          ),
        setBranchUpstream: (input) =>
          withRemoteHostOps("SourceControlHost.setBranchUpstream", input.cwd, (ops) =>
            ops.setBranchUpstream(input),
          ),
        createBranch: (input) =>
          withRemoteHostOps("SourceControlHost.createBranch", input.cwd, (ops) =>
            ops.createBranch(input),
          ),
        writeConfigValue: (input) =>
          withRemoteHostOps("SourceControlHost.writeConfigValue", input.cwd, (ops) =>
            ops.writeConfigValue(input),
          ),
        switchRef: (input) =>
          withRemoteHostOps("SourceControlHost.switchRef", input.cwd, (_ops, driver) =>
            driver.switchRef(input),
          ),
      },
    });
  }),
).pipe(Layer.provide(SecretResolverLayer.layer));
