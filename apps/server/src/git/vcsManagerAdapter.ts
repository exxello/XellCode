import {
  GitCommandError,
  type VcsCreateRefInput,
  type VcsCreateWorktreeInput,
  type VcsListRefsInput,
  type VcsSwitchRefInput,
} from "@t3tools/contracts/git";
import {
  type VcsCommitOptions,
  type VcsCreateWorktreeOptions,
  type VcsDriverError,
  type VcsDriverInstance,
  type VcsLocalStatusOptions,
  type VcsNothingToCommitError,
  type VcsPreparedCheckout,
  type VcsRemoteHostOps,
  type VcsRemoteStatusOptions,
} from "@t3tools/vcs-core/server/VcsDriver";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

export const isAliasOfUpstreamHead = (
  branch: string,
  upstreamBranch: string,
  upstreamRef: string,
) =>
  branch === upstreamBranch ||
  (branch.endsWith(`/${upstreamBranch}`) && upstreamRef.endsWith(`/${branch}`));

const NON_REPOSITORY_STDERR_PHRASES = [
  "not a git repository",
  "gitfile does not point to a valid repository",
  "not a lore repository",
  "no enabled vcs repository",
] as const;

export function isNonRepositoryGitStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return NON_REPOSITORY_STDERR_PHRASES.some((phrase) => normalized.includes(phrase));
}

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

const unsupportedError = (
  operation: string,
  cwd: string,
  driver: VcsDriverInstance,
  feature: string,
) =>
  new GitCommandError({
    operation,
    command: driver.kind,
    cwd,
    detail: `${driver.definition.label} does not support ${feature}.`,
  });

/**
 * Polymorphic VCS adapter backed by `VcsDriverRegistry` for `GitManager`.
 * Dispatches generic VCS operations to whichever plugin owns `cwd` (Lore, Git, or external),
 * and gates remote-hosting operations on `driver.remoteHostOps`.
 */
export function makeVcsManagerAdapter(registry: VcsDriverRegistry.VcsDriverRegistry["Service"]) {
  const withDriver = <A>(
    operation: string,
    cwd: string,
    run: (driver: VcsDriverInstance) => Effect.Effect<A, VcsDriverError>,
  ): Effect.Effect<A, GitCommandError> =>
    registry.resolve({ cwd }).pipe(
      Effect.flatMap((handle) => run(handle.driver)),
      Effect.mapError((error) => toGitCommandError(operation, cwd, error)),
    );

  const withRemoteHost = <A>(
    operation: string,
    cwd: string,
    run: (ops: VcsRemoteHostOps, driver: VcsDriverInstance) => Effect.Effect<A, VcsDriverError>,
  ): Effect.Effect<A, GitCommandError> =>
    withDriver(operation, cwd, (driver) => {
      if (!driver.remoteHostOps) {
        return Effect.fail(unsupportedError(operation, cwd, driver, "remote hosting operations"));
      }
      return run(driver.remoteHostOps, driver);
    });

  return {
    execute: (input: Parameters<VcsRemoteHostOps["execute"]>[0]) =>
      withRemoteHost(input.operation, input.cwd, (ops) => ops.execute(input)),
    readConfigValue: (cwd: string, key: string) =>
      withRemoteHost("GitManager.readConfigValue", cwd, (ops) => ops.readConfigValue(cwd, key)),
    writeConfigValue: (input: {
      readonly cwd: string;
      readonly key: string;
      readonly value: string;
    }) =>
      withRemoteHost("GitManager.writeConfigValue", input.cwd, (ops) =>
        ops.writeConfigValue(input),
      ),
    resolvePrimaryRemoteName: (cwd: string) =>
      withRemoteHost("GitManager.resolvePrimaryRemoteName", cwd, (ops) =>
        ops.resolvePrimaryRemoteName(cwd),
      ),
    resolvePublishedBranchRef: (cwd: string, branch: string) =>
      withRemoteHost("GitManager.resolvePublishedBranchRef", cwd, (ops) =>
        ops.resolvePublishedBranchRef(cwd, branch),
      ),
    ensureRemote: (input: {
      readonly cwd: string;
      readonly preferredName: string;
      readonly url: string;
    }) => withRemoteHost("GitManager.ensureRemote", input.cwd, (ops) => ops.ensureRemote(input)),
    fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => withRemoteHost("GitManager.fetchRemote", input.cwd, (ops) => ops.fetchRemote(input)),
    remoteExists: (input: { readonly cwd: string; readonly remoteName: string }) =>
      withRemoteHost("GitManager.remoteExists", input.cwd, (ops) => ops.remoteExists(input)),
    remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) =>
      withRemoteHost("GitManager.remoteBranchExists", input.cwd, (ops) =>
        ops.remoteBranchExists(input),
      ),
    resolveCommit: (input: { readonly cwd: string; readonly revision: string }) =>
      withRemoteHost("GitManager.resolveCommit", input.cwd, (ops) => ops.resolveCommit(input)),
    fetchRefIntoBranch: (input: {
      readonly cwd: string;
      readonly ref: string;
      readonly branch: string;
      readonly remoteName?: string;
    }) =>
      withRemoteHost("GitManager.fetchRefIntoBranch", input.cwd, (ops) =>
        ops.fetchRefIntoBranch(input),
      ),
    fetchRefCommit: (input: {
      readonly cwd: string;
      readonly ref: string;
      readonly remoteName?: string;
    }) =>
      withRemoteHost("GitManager.fetchRefCommit", input.cwd, (ops) => ops.fetchRefCommit(input)),
    refreshCheckedOutBranch: (input: {
      readonly cwd: string;
      readonly targetCommit: string;
      readonly branch?: string | undefined;
      readonly resetWhenHeadCommit?: string | null | undefined;
    }) =>
      withRemoteHost("GitManager.refreshCheckedOutBranch", input.cwd, (ops) =>
        ops.refreshCheckedOutBranch(input),
      ),
    fetchRemoteBranch: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly remoteBranch: string;
      readonly localBranch: string;
    }) =>
      withRemoteHost("GitManager.fetchRemoteBranch", input.cwd, (ops) =>
        ops.fetchRemoteBranch(input),
      ),
    fetchRemoteTrackingBranch: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly remoteBranch: string;
    }) =>
      withRemoteHost("GitManager.fetchRemoteTrackingBranch", input.cwd, (ops) =>
        ops.fetchRemoteTrackingBranch(input),
      ),
    setBranchUpstream: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly remoteName: string;
      readonly remoteBranch: string;
    }) =>
      withRemoteHost("GitManager.setBranchUpstream", input.cwd, (ops) =>
        ops.setBranchUpstream(input),
      ),
    createBranch: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly startPoint: string;
    }) => withRemoteHost("GitManager.createBranch", input.cwd, (ops) => ops.createBranch(input)),

    statusDetails: (cwd: string, options?: Pick<VcsLocalStatusOptions, "includeNumstat">) =>
      withDriver("GitManager.statusDetails", cwd, (driver) => driver.statusDetails(cwd, options)),
    statusDetailsLocal: (cwd: string, options?: VcsLocalStatusOptions) =>
      withDriver("GitManager.statusDetailsLocal", cwd, (driver) =>
        driver.statusDetailsLocal(cwd, options),
      ),
    statusDetailsRemote: (cwd: string, options?: VcsRemoteStatusOptions) =>
      withDriver("GitManager.statusDetailsRemote", cwd, (driver) =>
        driver.statusDetailsRemote(cwd, options),
      ),
    readCurrentBranch: (cwd: string) =>
      withDriver("GitManager.readCurrentBranch", cwd, (driver) => driver.readCurrentBranch(cwd)),
    readNonDefaultBranch: (cwd: string) =>
      registry.detect({ cwd }).pipe(
        Effect.flatMap((handle) =>
          handle ? handle.driver.readNonDefaultBranch(cwd) : Effect.succeed(null),
        ),
        Effect.mapError((error) =>
          toGitCommandError("GitManager.readNonDefaultBranch", cwd, error),
        ),
      ),
    listRefs: (input: VcsListRefsInput) =>
      withDriver("GitManager.listRefs", input.cwd, (driver) => driver.listRefs(input)),
    listLocalBranchNames: (cwd: string) =>
      withDriver("GitManager.listLocalBranchNames", cwd, (driver) =>
        driver.listLocalBranchNames(cwd),
      ),
    createRef: (input: VcsCreateRefInput & { readonly startPoint?: string }) =>
      withDriver("GitManager.createRef", input.cwd, (driver) => driver.createRef(input)),
    switchRef: (input: VcsSwitchRefInput) =>
      withDriver("GitManager.switchRef", input.cwd, (driver) => driver.switchRef(input)),
    readBranchBase: (cwd: string, branch: string) =>
      withDriver("GitManager.readBranchBase", cwd, (driver) =>
        driver.readBranchBase ? driver.readBranchBase(cwd, branch) : Effect.succeed(null),
      ),
    resolveBranchName: (cwd: string, refName: string) =>
      withDriver("GitManager.resolveBranchName", cwd, (driver) =>
        driver.resolveBranchName ? driver.resolveBranchName(cwd, refName) : Effect.succeed(null),
      ),
    resolveDefaultBranchName: (cwd: string, remoteName: string) =>
      withDriver("GitManager.resolveDefaultBranchName", cwd, (driver) =>
        driver.resolveDefaultBranchName
          ? driver.resolveDefaultBranchName(cwd, remoteName)
          : Effect.succeed(null),
      ),
    prepareCommitContext: (
      cwd: string,
      filePaths?: readonly string[],
      options?: { readonly includePatch?: boolean },
    ) =>
      withDriver("GitManager.prepareCommitContext", cwd, (driver) => {
        if (!driver.prepareCommitContext) {
          return Effect.fail(
            unsupportedError("GitManager.prepareCommitContext", cwd, driver, "commits"),
          );
        }
        return driver.prepareCommitContext(cwd, filePaths, options);
      }),
    commit: (
      cwd: string,
      subject: string,
      body: string,
      options?: VcsCommitOptions,
    ): Effect.Effect<
      { readonly commitSha: string; readonly indexSyncFailed?: boolean },
      GitCommandError | VcsNothingToCommitError
    > =>
      registry.resolve({ cwd }).pipe(
        Effect.mapError((error) => toGitCommandError("GitManager.commit", cwd, error)),
        Effect.flatMap((handle) => {
          if (!handle.driver.commit) {
            return Effect.fail(
              unsupportedError("GitManager.commit", cwd, handle.driver, "commits"),
            );
          }
          return handle.driver
            .commit(cwd, subject, body, options)
            .pipe(
              Effect.mapError((error) =>
                error._tag === "VcsNothingToCommitError"
                  ? error
                  : toGitCommandError("GitManager.commit", cwd, error),
              ),
            );
        }),
      ),
    pushCurrentBranch: (
      cwd: string,
      fallbackBranch: string | null,
      options?: {
        readonly remoteName?: string | null;
        readonly expectedBranch?: string | undefined;
      },
    ) =>
      withDriver("GitManager.pushCurrentBranch", cwd, (driver) => {
        if (!driver.pushCurrentBranch) {
          return Effect.fail(unsupportedError("GitManager.pushCurrentBranch", cwd, driver, "push"));
        }
        return driver.pushCurrentBranch(cwd, fallbackBranch, options);
      }),
    pushHooks: (cwd: string) =>
      withDriver("GitManager.pushHooks", cwd, (driver) =>
        driver.pushHooks ? driver.pushHooks(cwd) : Effect.succeed(null),
      ),
    resolvePushTarget: (
      cwd: string,
      current: { readonly branch: string; readonly hasUpstream: boolean },
    ) =>
      withDriver("GitManager.resolvePushTarget", cwd, (driver) =>
        driver.resolvePushTarget ? driver.resolvePushTarget(cwd, current) : Effect.succeed(null),
      ),
    readRangeContext: (cwd: string, baseRef: string) =>
      withDriver("GitManager.readRangeContext", cwd, (driver) => {
        if (!driver.readRangeContext) {
          return Effect.fail(
            unsupportedError("GitManager.readRangeContext", cwd, driver, "branch diff ranges"),
          );
        }
        return driver.readRangeContext(cwd, baseRef);
      }),
    createWorktree: (input: VcsCreateWorktreeInput, options?: VcsCreateWorktreeOptions) =>
      withDriver("GitManager.createWorktree", input.cwd, (driver) => {
        if (!driver.createWorktree) {
          return Effect.fail(
            unsupportedError("GitManager.createWorktree", input.cwd, driver, "worktrees"),
          );
        }
        return driver.createWorktree(input, options);
      }),
    removeWorktree: (input: Parameters<NonNullable<VcsDriverInstance["removeWorktree"]>>[0]) =>
      withDriver("GitManager.removeWorktree", input.cwd, (driver) => {
        if (!driver.removeWorktree) {
          return Effect.fail(
            unsupportedError("GitManager.removeWorktree", input.cwd, driver, "worktrees"),
          );
        }
        return driver.removeWorktree(input);
      }),
    resolveRemoteTrackingCommit: (
      input: Parameters<VcsRemoteHostOps["resolveRemoteTrackingCommit"]>[0],
    ) =>
      withRemoteHost("GitManager.resolveRemoteTrackingCommit", input.cwd, (ops) =>
        ops.resolveRemoteTrackingCommit(input),
      ),
    prepareWorktreeCheckout: (
      cwd: string,
      refName: string,
    ): Effect.Effect<VcsPreparedCheckout, never, Scope.Scope> =>
      registry.detect({ cwd }).pipe(
        Effect.flatMap((handle) =>
          handle?.driver.prepareWorktreeCheckout
            ? handle.driver.prepareWorktreeCheckout(cwd, refName)
            : Effect.succeed(null as VcsPreparedCheckout),
        ),
        Effect.orElseSucceed(() => null as VcsPreparedCheckout),
      ),
    updateWorktreeSubmodules: (
      worktreePath: string,
      options?: Pick<VcsCreateWorktreeOptions, "progress" | "submodules">,
    ) =>
      registry.detect({ cwd: worktreePath }).pipe(
        Effect.flatMap((handle) =>
          handle?.driver.updateWorktreeSubmodules
            ? handle.driver.updateWorktreeSubmodules(worktreePath, options)
            : Effect.void,
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    listWorktreePaths: (cwd: string, include?: (worktree: string) => boolean) =>
      registry.detect({ cwd }).pipe(
        Effect.flatMap((handle) =>
          handle?.driver.listWorktreePaths
            ? handle.driver.listWorktreePaths(cwd, include)
            : Effect.succeed([] as string[]),
        ),
        Effect.mapError((error) => toGitCommandError("GitManager.listWorktreePaths", cwd, error)),
      ),
    invalidateRefs: (cwd: string) =>
      registry.detect({ cwd }).pipe(
        Effect.flatMap((handle) =>
          handle?.driver.invalidateRefs ? handle.driver.invalidateRefs(cwd) : Effect.void,
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    clearWorktreeCheckoutCache: Effect.gen(function* () {
      const plugins = yield* registry.listPlugins();
      for (const plugin of plugins) {
        if (!plugin.enabled || !plugin.definition.capabilities.supportsWorktrees) continue;
        const driver = yield* registry.get(plugin.kind).pipe(Effect.orElseSucceed(() => null));
        if (driver?.clearWorktreeCheckoutCache) {
          yield* driver.clearWorktreeCheckoutCache.pipe(Effect.ignore);
        }
      }
    }),
  };
}
