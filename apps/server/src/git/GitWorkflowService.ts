import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import type * as Scope from "effect/Scope";

import {
  GitManagerError,
  GitCommandError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type VcsPullResult,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  type VcsRemoveWorktreeInput,
} from "@t3tools/contracts/git";
import type { VcsError } from "@t3tools/contracts/vcs";
import type {
  VcsCreateWorktreeOptions,
  VcsDriverError,
  VcsDriverInstance,
  VcsPreparedCheckout,
  VcsRemoteHostOps,
  VcsRemoteStatusDetails,
  VcsStatusPollResult,
  VcsWorktreeBaseRemote,
} from "@t3tools/vcs-core/server/VcsDriver";

import * as GitManager from "./GitManager.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { withGitActionLease, withGitCheckoutLease } from "../workspace/workspaceLease.ts";

export interface GitWorkflowCheckoutOptions {
  /** Runs inside the checkout lease before changing HEAD. */
  readonly beforeCheckout?: Effect.Effect<void, GitCommandError>;
}

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly hasCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly hasRefNamed: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly currentBranch: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly upstreamDivergence: (cwd: string) => Effect.Effect<
      {
        readonly refName: string;
        readonly aheadCount: number;
        readonly behindCount: number;
        readonly details: VcsRemoteStatusDetails;
      } | null,
      GitManagerServiceError
    >;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly readStatusRefreshRefs: (cwd: string) => Effect.Effect<string | null>;
    readonly readStatusPoll: (
      cwd: string,
      branch: string | null,
      refreshUpstream: boolean,
    ) => Effect.Effect<VcsStatusPollResult | null>;
    readonly readRefSnapshot: (cwd: string, refs?: string) => Effect.Effect<string | null>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    /** The checkout's own HEAD / branch watch file, when the active VCS exposes one. */
    readonly headPath: (cwd: string) => Effect.Effect<string | null, never>;
    readonly pullCurrentBranch: (cwd: string) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly autoPullDefaultBranch: (
      cwd: string,
      expectedBranch: string,
    ) => Effect.Effect<
      VcsPullResult | "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
      GitCommandError
    >;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitManager.GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: VcsCreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly prepareWorktreeCheckout: (
      cwd: string,
      refName: string,
    ) => Effect.Effect<VcsPreparedCheckout, never, Scope.Scope>;
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly fallbackRemoteName: string;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string },
      GitCommandError
    >;
    readonly resolveWorktreeBaseRemote: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<VcsWorktreeBaseRemote | null, GitCommandError>;
    readonly fetchWorktreeBaseCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly remote?: VcsWorktreeBaseRemote;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string } | null,
      GitCommandError
    >;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput & { readonly allowUntracked?: boolean },
    ) => Effect.Effect<void, GitCommandError>;
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
      readonly path: string;
      readonly branch?: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly deleteLocalBranch: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly force?: boolean;
    }) => Effect.Effect<void, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
      options?: GitWorkflowCheckoutOptions,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly renameBranch: (input: {
      readonly exactName?: boolean;
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
  }
>()("t3/git/GitWorkflowService") {}

function nonRepositoryLocalStatus(): VcsStatusLocalResult {
  return {
    isRepo: false,
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  };
}

function nonRepositoryStatus(): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

const detectionDetail = (cause: VcsError, fallback: string) =>
  cause._tag === "VcsRepositoryDetectionError" || cause._tag === "VcsUnsupportedOperationError"
    ? cause.detail
    : fallback;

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

const toGitManagerError = (
  operation: string,
  cwd: string,
  error: VcsDriverError,
): GitManagerServiceError =>
  error._tag === "GitCommandError"
    ? error
    : new GitManagerError({
        operation,
        cwd,
        detail: error.message,
        cause: error,
      });

const unsupportedCommandError = (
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

type GitWorkflowManager = Pick<
  GitManager.GitManager["Service"],
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "runStackedAction"
  | "createWorktree"
  | "prepareWorktreeCheckout"
  | "updateWorktreeSubmodules"
>;

const makeWithGitManager = Effect.fn("GitWorkflowService.makeWithGitManager")(function* (
  gitManager: GitWorkflowManager,
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const fileSystem = yield* FileSystem.FileSystem;

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const checkoutRoot = (rootPath: string) =>
    fileSystem.realPath(rootPath).pipe(Effect.orElseSucceed(() => rootPath));
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    checkoutRoot(rootPath).pipe(Effect.flatMap((cwd) => withGitCheckoutLease(cwd, effect)));

  const resolveForManager = Effect.fn("GitWorkflowService.resolveForManager")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: detectionDetail(cause, "Failed to resolve the VCS plugin for this workflow."),
            cause,
          }),
      ),
    );
  });

  const resolveForCommand = Effect.fn("GitWorkflowService.resolveForCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: detectionDetail(cause, "Failed to resolve the VCS plugin for this command."),
            cause,
          }),
      ),
    );
  });

  const withRemoteHostOps = <A>(
    operation: string,
    cwd: string,
    run: (ops: VcsRemoteHostOps, driver: VcsDriverInstance) => Effect.Effect<A, VcsDriverError>,
  ): Effect.Effect<A, GitCommandError> =>
    resolveForCommand(operation, cwd).pipe(
      Effect.flatMap((handle) => {
        if (!handle.driver.remoteHostOps) {
          return Effect.fail(
            unsupportedCommandError(operation, cwd, handle.driver, "remote hosting operations"),
          );
        }
        return run(handle.driver.remoteHostOps, handle.driver).pipe(
          Effect.mapError((error) => toGitCommandError(operation, cwd, error)),
        );
      }),
    );

  const detectForStatus = Effect.fn("GitWorkflowService.detectForStatus")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: "Failed to detect a VCS repository for this workflow.",
            cause,
          }),
      ),
    );
  });

  const detectForCommand = Effect.fn("GitWorkflowService.detectForCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: "Failed to detect a VCS repository for this command.",
            cause,
          }),
      ),
    );
  });

  const routeGitManager =
    <Input extends { readonly cwd: string }, Output>(
      operation: string,
      run: (input: Input) => Effect.Effect<Output, GitManagerServiceError>,
    ) =>
    (input: Input) =>
      resolveForManager(operation, input.cwd).pipe(Effect.andThen(run(input)));

  return GitWorkflowService.of({
    repositoryRoot: Effect.fn("GitWorkflowService.repositoryRoot")(function (cwd) {
      return detectForStatus("GitWorkflowService.repositoryRoot", cwd).pipe(
        Effect.map((handle) => handle?.repository.rootPath ?? null),
      );
    }),
    hasCommit: Effect.fn("GitWorkflowService.hasCommit")(function (input) {
      return resolveForCommand("GitWorkflowService.hasCommit", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle.driver.hasCommit
            ? handle.driver
                .hasCommit(input)
                .pipe(
                  Effect.mapError((error) =>
                    toGitCommandError("GitWorkflowService.hasCommit", input.cwd, error),
                  ),
                )
            : Effect.succeed(false),
        ),
      );
    }),
    hasRefNamed: Effect.fn("GitWorkflowService.hasRefNamed")(function (input) {
      if (/[*?[\\]/.test(input.refName)) {
        return Effect.succeed(false);
      }
      return resolveForCommand("GitWorkflowService.hasRefNamed", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle.driver.hasRefNamed
            ? handle.driver
                .hasRefNamed(input)
                .pipe(
                  Effect.mapError((error) =>
                    toGitCommandError("GitWorkflowService.hasRefNamed", input.cwd, error),
                  ),
                )
            : Effect.succeed(false),
        ),
      );
    }),
    status: Effect.fn("GitWorkflowService.status")(function (input) {
      return detectForStatus("GitWorkflowService.status", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle ? gitManager.status(input) : Effect.succeed(nonRepositoryStatus()),
        ),
      );
    }),
    localStatus: Effect.fn("GitWorkflowService.localStatus")(function (input, options) {
      return detectForStatus("GitWorkflowService.localStatus", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle
            ? gitManager.localStatus(input, options)
            : Effect.succeed(nonRepositoryLocalStatus()),
        ),
      );
    }),
    currentBranch: Effect.fn("GitWorkflowService.currentBranch")(function* (cwd) {
      const handle = yield* detectForStatus("GitWorkflowService.currentBranch", cwd);
      if (!handle) return null;
      return yield* handle.driver
        .readCurrentBranch(cwd)
        .pipe(
          Effect.mapError((error) =>
            toGitManagerError("GitWorkflowService.currentBranch", cwd, error),
          ),
        );
    }),
    upstreamDivergence: Effect.fn("GitWorkflowService.upstreamDivergence")(function* (cwd) {
      const handle = yield* detectForStatus("GitWorkflowService.upstreamDivergence", cwd);
      if (!handle) return null;
      const details = yield* handle.driver
        .statusDetailsRemote(cwd, { refreshUpstream: false })
        .pipe(
          Effect.mapError((error) =>
            toGitManagerError("GitWorkflowService.upstreamDivergence", cwd, error),
          ),
        );
      return details.hasUpstream && details.branch !== null
        ? {
            refName: details.branch,
            aheadCount: details.aheadCount,
            behindCount: details.behindCount,
            details,
          }
        : null;
    }),
    remoteStatus: Effect.fn("GitWorkflowService.remoteStatus")(function (input, options) {
      return detectForStatus("GitWorkflowService.remoteStatus", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle ? gitManager.remoteStatus(input, options) : Effect.succeed(null),
        ),
      );
    }),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    readStatusRefreshRefs: Effect.fn("GitWorkflowService.readStatusRefreshRefs")(function* (cwd) {
      return yield* registry.detect({ cwd }).pipe(
        Effect.flatMap((handle) =>
          handle?.driver.readStatusRefreshRefs
            ? handle.driver.readStatusRefreshRefs(cwd)
            : Effect.succeed(null),
        ),
        Effect.orElseSucceed(() => null),
      );
    }),
    readStatusPoll: Effect.fn("GitWorkflowService.readStatusPoll")(
      function* (cwd, branch, refreshUpstream) {
        return yield* registry.detect({ cwd }).pipe(
          Effect.flatMap((handle) =>
            handle?.driver.readStatusPoll
              ? handle.driver.readStatusPoll(cwd, branch, refreshUpstream)
              : Effect.succeed(null),
          ),
          Effect.orElseSucceed(() => null),
        );
      },
    ),
    readRefSnapshot: Effect.fn("GitWorkflowService.readRefSnapshot")(function* (cwd, refs) {
      return yield* registry.detect({ cwd }).pipe(
        Effect.flatMap((handle) =>
          handle?.driver.readRefSnapshot
            ? handle.driver.readRefSnapshot(cwd, refs)
            : Effect.succeed(null),
        ),
        Effect.orElseSucceed(() => null),
      );
    }),
    invalidateStatus: gitManager.invalidateStatus,
    headPath: Effect.fn("GitWorkflowService.headPath")(function* (cwd) {
      if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
      const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
      if (!handle?.driver.headWatchPath) return null;
      return yield* handle.driver.headWatchPath(cwd).pipe(Effect.orElseSucceed(() => null));
    }),
    pullCurrentBranch: Effect.fn("GitWorkflowService.pullCurrentBranch")(function* (cwd) {
      const handle = yield* resolveForCommand("GitWorkflowService.pullCurrentBranch", cwd);
      const pullFn = handle.driver.pullCurrentBranch;
      if (!pullFn) {
        return yield* unsupportedCommandError(
          "GitWorkflowService.pullCurrentBranch",
          cwd,
          handle.driver,
          "pull / sync",
        );
      }
      return yield* withCheckoutLease(
        handle.repository.rootPath,
        pullFn(cwd).pipe(
          Effect.mapError((error) =>
            toGitCommandError("GitWorkflowService.pullCurrentBranch", cwd, error),
          ),
        ),
      );
    }),
    autoPullDefaultBranch: Effect.fn("GitWorkflowService.autoPullDefaultBranch")(
      function* (cwd, expectedBranch) {
        const handle = yield* resolveForCommand("GitWorkflowService.autoPullDefaultBranch", cwd);
        const pullFn = handle.driver.pullCurrentBranch;
        if (!pullFn) {
          return "checkout-changed" as const;
        }
        return yield* withCheckoutLease(
          handle.repository.rootPath,
          Effect.gen(function* () {
            const local = yield* handle.driver
              .statusDetailsLocal(cwd, {
                includeNumstat: false,
                fullStatCheck: true,
              })
              .pipe(
                Effect.mapError((error) =>
                  toGitCommandError("GitWorkflowService.autoPullDefaultBranch", cwd, error),
                ),
              );
            if (
              !local.isRepo ||
              local.branch !== expectedBranch ||
              !local.hasUpstream ||
              local.aheadCount > 0 ||
              local.behindCount <= 0
            ) {
              return "checkout-changed" as const;
            }
            if (!local.isDefaultBranch) return "not-on-default-branch" as const;
            if (local.hasWorkingTreeChanges) return "working-tree-changes" as const;
            return yield* pullFn(cwd).pipe(
              Effect.mapError((error) =>
                toGitCommandError("GitWorkflowService.autoPullDefaultBranch", cwd, error),
              ),
            );
          }),
        );
      },
    ),
    runStackedAction: Effect.fn("GitWorkflowService.runStackedAction")(function (input, options) {
      return resolveForManager("GitWorkflowService.runStackedAction", input.cwd).pipe(
        Effect.flatMap((handle) => checkoutRoot(handle.repository.rootPath)),
        Effect.flatMap((cwd) =>
          withGitActionLease(cwd, (withLocalChanges) =>
            gitManager.runStackedAction(input, { ...options, withLocalChanges }),
          ),
        ),
      );
    }),
    resolvePullRequest: routeGitManager(
      "GitWorkflowService.resolvePullRequest",
      gitManager.resolvePullRequest,
    ),
    preparePullRequestThread: Effect.fn("GitWorkflowService.preparePullRequestThread")(
      function (input, options) {
        return resolveForManager("GitWorkflowService.preparePullRequestThread", input.cwd).pipe(
          Effect.flatMap((handle) =>
            input.mode === "local"
              ? withCheckoutLease(
                  handle.repository.rootPath,
                  (options?.beforeCheckout ?? Effect.void).pipe(
                    Effect.andThen(gitManager.preparePullRequestThread(input)),
                  ),
                )
              : gitManager.preparePullRequestThread(input),
          ),
        );
      },
    ),
    listRefs: Effect.fn("GitWorkflowService.listRefs")(function (input) {
      return detectForCommand("GitWorkflowService.listRefs", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle
            ? handle.driver
                .listRefs(input)
                .pipe(
                  Effect.mapError((error) =>
                    toGitCommandError("GitWorkflowService.listRefs", input.cwd, error),
                  ),
                )
            : Effect.succeed(nonRepositoryListRefs()),
        ),
      );
    }),
    createWorktree: Effect.fn("GitWorkflowService.createWorktree")(function (input, options) {
      return resolveForCommand("GitWorkflowService.createWorktree", input.cwd).pipe(
        Effect.andThen(gitManager.createWorktree(input, options)),
      );
    }),
    prepareWorktreeCheckout: gitManager.prepareWorktreeCheckout,
    updateWorktreeSubmodules: Effect.fn("GitWorkflowService.updateWorktreeSubmodules")(
      function (input) {
        return resolveForCommand("GitWorkflowService.updateWorktreeSubmodules", input.cwd).pipe(
          Effect.andThen(gitManager.updateWorktreeSubmodules(input)),
        );
      },
    ),
    listLocalBranchNames: Effect.fn("GitWorkflowService.listLocalBranchNames")(function (cwd) {
      return resolveForCommand("GitWorkflowService.listLocalBranchNames", cwd).pipe(
        Effect.flatMap((handle) =>
          handle.driver
            .listLocalBranchNames(cwd)
            .pipe(
              Effect.mapError((error) =>
                toGitCommandError("GitWorkflowService.listLocalBranchNames", cwd, error),
              ),
            ),
        ),
      );
    }),
    fetchRemote: Effect.fn("GitWorkflowService.fetchRemote")(function (input) {
      return withRemoteHostOps("GitWorkflowService.fetchRemote", input.cwd, (ops) =>
        ops.fetchRemote(input),
      );
    }),
    remoteExists: Effect.fn("GitWorkflowService.remoteExists")(function (input) {
      return withRemoteHostOps("GitWorkflowService.remoteExists", input.cwd, (ops) =>
        ops.remoteExists(input),
      );
    }),
    remoteBranchExists: Effect.fn("GitWorkflowService.remoteBranchExists")(function (input) {
      return withRemoteHostOps("GitWorkflowService.remoteBranchExists", input.cwd, (ops) =>
        ops.remoteBranchExists(input),
      );
    }),
    resolvePrimaryRemoteName: Effect.fn("GitWorkflowService.resolvePrimaryRemoteName")(
      function (cwd) {
        return withRemoteHostOps("GitWorkflowService.resolvePrimaryRemoteName", cwd, (ops) =>
          ops.resolvePrimaryRemoteName(cwd),
        );
      },
    ),
    resolvePublishedBranchRef: Effect.fn("GitWorkflowService.resolvePublishedBranchRef")(
      function (cwd, branch) {
        return withRemoteHostOps("GitWorkflowService.resolvePublishedBranchRef", cwd, (ops) =>
          ops.resolvePublishedBranchRef(cwd, branch),
        );
      },
    ),
    resolveRemoteTrackingCommit: Effect.fn("GitWorkflowService.resolveRemoteTrackingCommit")(
      function (input) {
        return withRemoteHostOps(
          "GitWorkflowService.resolveRemoteTrackingCommit",
          input.cwd,
          (ops) => ops.resolveRemoteTrackingCommit(input),
        );
      },
    ),
    resolveWorktreeBaseRemote: Effect.fn("GitWorkflowService.resolveWorktreeBaseRemote")(
      function (input) {
        return withRemoteHostOps("GitWorkflowService.resolveWorktreeBaseRemote", input.cwd, (ops) =>
          ops.resolveWorktreeBaseRemote(input),
        ).pipe(Effect.orElseSucceed(() => null));
      },
    ),
    fetchWorktreeBaseCommit: Effect.fn("GitWorkflowService.fetchWorktreeBaseCommit")(
      function (input) {
        return withRemoteHostOps("GitWorkflowService.fetchWorktreeBaseCommit", input.cwd, (ops) =>
          ops.fetchWorktreeBaseCommit(input),
        ).pipe(Effect.orElseSucceed(() => null));
      },
    ),
    resolveDefaultBranchName: Effect.fn("GitWorkflowService.resolveDefaultBranchName")(
      function (cwd, remoteName) {
        return resolveForCommand("GitWorkflowService.resolveDefaultBranchName", cwd).pipe(
          Effect.flatMap((handle) =>
            handle.driver.resolveDefaultBranchName
              ? handle.driver
                  .resolveDefaultBranchName(cwd, remoteName)
                  .pipe(
                    Effect.mapError((error) =>
                      toGitCommandError("GitWorkflowService.resolveDefaultBranchName", cwd, error),
                    ),
                  )
              : Effect.succeed(null),
          ),
        );
      },
    ),
    // A bare project may have no work tree at `cwd`; try the worktree path or enabled plugins.
    removeWorktree: Effect.fn("GitWorkflowService.removeWorktree")(function* (input) {
      const handle =
        (yield* registry.detect({ cwd: input.cwd }).pipe(Effect.orElseSucceed(() => null))) ??
        (yield* registry.detect({ cwd: input.path }).pipe(Effect.orElseSucceed(() => null)));
      if (handle?.driver.removeWorktree) {
        return yield* handle.driver
          .removeWorktree(input)
          .pipe(
            Effect.mapError((error) =>
              toGitCommandError("GitWorkflowService.removeWorktree", input.cwd, error),
            ),
          );
      }
      const plugins = yield* registry.listPlugins(input.cwd);
      for (const plugin of plugins) {
        if (!plugin.enabled || !plugin.definition.capabilities.supportsWorktrees) continue;
        const driver = yield* registry
          .get(plugin.kind, { cwd: input.cwd })
          .pipe(Effect.orElseSucceed(() => null));
        if (driver?.removeWorktree) {
          return yield* driver
            .removeWorktree(input)
            .pipe(
              Effect.mapError((error) =>
                toGitCommandError("GitWorkflowService.removeWorktree", input.cwd, error),
              ),
            );
        }
      }
    }),
    pruneWorktrees: Effect.fn("GitWorkflowService.pruneWorktrees")(function (input) {
      return resolveForCommand("GitWorkflowService.pruneWorktrees", input.cwd).pipe(
        Effect.flatMap((handle) =>
          handle.driver.pruneWorktrees
            ? handle.driver
                .pruneWorktrees(input)
                .pipe(
                  Effect.mapError((error) =>
                    toGitCommandError("GitWorkflowService.pruneWorktrees", input.cwd, error),
                  ),
                )
            : Effect.void,
        ),
      );
    }),
    deleteLocalBranch: Effect.fn("GitWorkflowService.deleteLocalBranch")(function (input) {
      return resolveForCommand("GitWorkflowService.deleteLocalBranch", input.cwd).pipe(
        Effect.flatMap((handle) => {
          if (!handle.driver.deleteLocalBranch) {
            return Effect.fail(
              unsupportedCommandError(
                "GitWorkflowService.deleteLocalBranch",
                input.cwd,
                handle.driver,
                "branch deletion",
              ),
            );
          }
          return handle.driver
            .deleteLocalBranch(input)
            .pipe(
              Effect.mapError((error) =>
                toGitCommandError("GitWorkflowService.deleteLocalBranch", input.cwd, error),
              ),
            );
        }),
      );
    }),
    createRef: Effect.fn("GitWorkflowService.createRef")(function (input, options) {
      return resolveForCommand("GitWorkflowService.createRef", input.cwd).pipe(
        Effect.flatMap((handle) => {
          const runCreate = handle.driver
            .createRef(input)
            .pipe(
              Effect.mapError((error) =>
                toGitCommandError("GitWorkflowService.createRef", input.cwd, error),
              ),
            );
          return input.switchRef
            ? withCheckoutLease(
                handle.repository.rootPath,
                (options?.beforeCheckout ?? Effect.void).pipe(Effect.andThen(runCreate)),
              )
            : runCreate;
        }),
      );
    }),
    switchRef: Effect.fn("GitWorkflowService.switchRef")(function (input, options) {
      return resolveForCommand("GitWorkflowService.switchRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          withCheckoutLease(
            handle.repository.rootPath,
            (options?.beforeCheckout ?? Effect.void).pipe(
              Effect.andThen(
                Effect.scoped(
                  handle.driver
                    .switchRef(input)
                    .pipe(
                      Effect.mapError((error) =>
                        toGitCommandError("GitWorkflowService.switchRef", input.cwd, error),
                      ),
                    ),
                ),
              ),
            ),
          ),
        ),
      );
    }),
    renameBranch: Effect.fn("GitWorkflowService.renameBranch")(function (input) {
      return resolveForManager("GitWorkflowService.renameBranch", input.cwd).pipe(
        Effect.flatMap((handle) => {
          if (!handle.driver.renameBranch) {
            return Effect.fail(
              new GitManagerError({
                operation: "GitWorkflowService.renameBranch",
                cwd: input.cwd,
                detail: `${handle.driver.definition.label} does not support branch renaming.`,
              }),
            );
          }
          return handle.driver
            .renameBranch(input)
            .pipe(
              Effect.mapError((error) =>
                toGitManagerError("GitWorkflowService.renameBranch", input.cwd, error),
              ),
            );
        }),
      );
    }),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const gitManager = yield* GitManager.GitManager;
  return yield* makeWithGitManager(gitManager);
});

export const layer = Layer.effect(GitWorkflowService, make);

/**
 * VCS-only workflow layer backed directly by `VcsDriverRegistry` without requiring `GitManager`
 * (pull-request / stacked-action operations fail if called).
 */
export const layerGitOnly = Layer.effect(
  GitWorkflowService,
  Effect.gen(function* () {
    const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
    const unsupported = (op: string) => Effect.die(`GitWorkflowService.layerGitOnly: ${op}`);
    return yield* makeWithGitManager({
      status: () => unsupported("status"),
      localStatus: () => unsupported("localStatus"),
      remoteStatus: () => unsupported("remoteStatus"),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => unsupported("resolvePullRequest"),
      preparePullRequestThread: () => unsupported("preparePullRequestThread"),
      runStackedAction: () => unsupported("runStackedAction"),
      createWorktree: (input, options) =>
        registry.resolve({ cwd: input.cwd }).pipe(
          Effect.flatMap((handle) => {
            if (!handle.driver.createWorktree) {
              return Effect.fail(
                unsupportedCommandError(
                  "GitWorkflowService.layerGitOnly.createWorktree",
                  input.cwd,
                  handle.driver,
                  "worktrees",
                ),
              );
            }
            return handle.driver.createWorktree(input, options);
          }),
          Effect.mapError((error) =>
            toGitCommandError("GitWorkflowService.layerGitOnly.createWorktree", input.cwd, error),
          ),
        ),
      prepareWorktreeCheckout: (cwd, refName) =>
        registry.detect({ cwd }).pipe(
          Effect.flatMap((handle) =>
            handle?.driver.prepareWorktreeCheckout
              ? handle.driver.prepareWorktreeCheckout(cwd, refName)
              : Effect.succeed(undefined as VcsPreparedCheckout),
          ),
          Effect.orElseSucceed(() => undefined as VcsPreparedCheckout),
        ),
      updateWorktreeSubmodules: (input) =>
        registry.detect({ cwd: input.cwd }).pipe(
          Effect.flatMap((handle) =>
            handle?.driver.updateWorktreeSubmodules
              ? handle.driver.updateWorktreeSubmodules(input.worktreePath)
              : Effect.void,
          ),
          Effect.orElseSucceed(() => undefined),
        ),
    });
  }),
);
