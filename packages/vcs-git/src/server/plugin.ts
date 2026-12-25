import { GitCommandError } from "@t3tools/contracts/git";
import {
  VcsNothingToCommitError,
  type VcsDriverInstance,
  type VcsRemoteHostOps,
} from "@t3tools/vcs-core/server/VcsDriver";
import { defineVcsPlugin, VCS_PLUGIN_API_VERSION } from "@t3tools/vcs-core/server/plugin";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { gitVcsDefinition } from "../shared/definition.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import type { PreparedCheckout } from "./worktreeCheckoutCache.ts";

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

export type GitVcsBaseShape = Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>;

const liveFreshness = Effect.map(DateTime.now, (observedAt) => ({
  source: "live-local" as const,
  observedAt,
  expiresAt: Option.none(),
}));

const makeFallbackBaseShape = (core: GitVcsDriver.GitVcsDriver["Service"]): GitVcsBaseShape => {
  const detectRepository: GitVcsBaseShape["detectRepository"] = Effect.fn(
    "GitVcsDriver.detectRepository",
  )(
    function* (cwd: string) {
      const result = yield* core.execute({
        operation: "GitVcsDriver.detectRepository",
        cwd,
        args: ["rev-parse", "--show-toplevel"],
        allowNonZeroExit: true,
      });
      if (result.exitCode !== 0) return null;
      const rootPath = result.stdout.trim();
      if (rootPath.length === 0) return null;
      return {
        kind: "git" as const,
        rootPath,
        metadataPath: null,
        freshness: yield* liveFreshness,
      };
    },
    Effect.orElseSucceed(() => null),
  );
  return {
    detectRepository,
    isInsideWorkTree: (cwd) => detectRepository(cwd).pipe(Effect.map((repo) => repo !== null)),
    initRepository: (input) =>
      core
        .execute({
          operation: "GitVcsDriver.initRepository",
          cwd: input.cwd,
          args: ["init"],
        })
        .pipe(Effect.asVoid, Effect.orDie),
    listWorkspaceFiles: () =>
      liveFreshness.pipe(Effect.map((freshness) => ({ paths: [], truncated: false, freshness }))),
    listRemotes: () => liveFreshness.pipe(Effect.map((freshness) => ({ remotes: [], freshness }))),
    filterIgnoredPaths: (_cwd, relativePaths) => Effect.succeed(relativePaths),
    execute: (input) =>
      core
        .execute({
          operation: input.operation,
          cwd: input.cwd,
          args: input.args,
          ...(input.allowNonZeroExit !== undefined
            ? { allowNonZeroExit: input.allowNonZeroExit }
            : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
        })
        .pipe(
          Effect.map((result) => ({
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
          })),
          Effect.orDie,
        ),
    checkpoints: {
      captureCheckpoint: () => Effect.succeed(null),
      resolveCleanHead: () => Effect.succeed(null),
      captureHeadCheckpoint: () => Effect.void,
      hasCheckpointRef: () => Effect.succeed(false),
      copyCheckpointRef: () => Effect.succeed(false),
      copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
      restoreCheckpoint: () => Effect.succeed(false),
      saveIndex: () => Effect.succeed(Effect.void),
      diffCheckpoints: () => Effect.succeed(""),
      listAuthoredPaths: () => Effect.succeed(null),
      deleteCheckpointRefs: () => Effect.void,
    },
  };
};

export function wrapGitVcsDriverCore(
  core: GitVcsDriver.GitVcsDriver["Service"],
  baseOverride?: GitVcsBaseShape,
): VcsDriverInstance {
  const base = baseOverride ?? makeFallbackBaseShape(core);

  const remoteHostOps: VcsRemoteHostOps = {
    execute: (input) => core.execute(input),
    readConfigValue: (cwd, key) => core.readConfigValue(cwd, key),
    writeConfigValue: (input) => core.writeConfigValue(input),
    resolvePrimaryRemoteName: (cwd) => core.resolvePrimaryRemoteName(cwd),
    resolvePublishedBranchRef: (cwd, branch) => core.resolvePublishedBranchRef(cwd, branch),
    ensureRemote: (input) => core.ensureRemote(input),
    fetchRemote: (input) => core.fetchRemote(input),
    remoteExists: (input) => core.remoteExists(input),
    remoteBranchExists: (input) => core.remoteBranchExists(input),
    resolveCommit: (input) => core.resolveCommit(input),
    fetchRefIntoBranch: (input) => core.fetchRefIntoBranch(input),
    fetchRefCommit: (input) => core.fetchRefCommit(input),
    refreshCheckedOutBranch: (input) => core.refreshCheckedOutBranch(input),
    fetchRemoteBranch: (input) => core.fetchRemoteBranch(input),
    fetchRemoteTrackingBranch: (input) => core.fetchRemoteTrackingBranch(input),
    setBranchUpstream: (input) => core.setBranchUpstream(input),
    createBranch: (input) => core.createBranch(input),
    resolveRemoteTrackingCommit: (input) => core.resolveRemoteTrackingCommit(input),
    resolveWorktreeBaseRemote: (input) => core.resolveWorktreeBaseRemote(input),
    fetchWorktreeBaseCommit: (input) => core.fetchWorktreeBaseCommit(input),
  };

  return {
    kind: "git",
    definition: gitVcsDefinition,
    capabilities: gitVcsDefinition.capabilities,

    detectRepository: base.detectRepository,
    isInsideWorkTree: base.isInsideWorkTree,
    initRepository: (input) =>
      base.initRepository(input).pipe(Effect.tap(() => core.invalidateRefs(input.cwd))),
    listWorkspaceFiles: base.listWorkspaceFiles,
    listRemotes: base.listRemotes,
    filterIgnoredPaths: base.filterIgnoredPaths,
    execute: base.execute,

    status: (input) =>
      core.status(input).pipe(
        Effect.map((result) => ({
          ...result,
          vcsKind: "git" as const,
          capabilities: gitVcsDefinition.capabilities,
        })),
      ),
    statusDetails: (cwd, options) => core.statusDetails(cwd, options),
    statusDetailsLocal: (cwd, options) => core.statusDetailsLocal(cwd, options),
    statusDetailsRemote: (cwd, options) => core.statusDetailsRemote(cwd, options),
    readCurrentBranch: (cwd) => core.readCurrentBranch(cwd),
    readNonDefaultBranch: (cwd) => core.readNonDefaultBranch(cwd),
    headWatchPath: (cwd) =>
      core
        .execute({
          operation: "GitVcsDriver.headWatchPath",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => {
            if (result.exitCode !== 0) return null;
            const trimmed = result.stdout.trim();
            return trimmed.length > 0 ? trimmed : null;
          }),
          Effect.orElseSucceed(() => null),
        ),
    readStatusRefreshRefs: (cwd) => core.readStatusRefreshRefs(cwd),
    readStatusPoll: (cwd, branch, refreshUpstream) =>
      core.readStatusPoll(cwd, branch, refreshUpstream),
    readRefSnapshot: (cwd, refs) => core.readRefSnapshot(cwd, refs),
    invalidateRefs: (cwd) => core.invalidateRefs(cwd),

    listRefs: (input) =>
      core.listRefs(input).pipe(
        Effect.map((result) => ({
          ...result,
          vcsKind: "git" as const,
        })),
      ),
    listLocalBranchNames: (cwd) => core.listLocalBranchNames(cwd),
    createRef: (input) => core.createRef(input),
    switchRef: (input) => core.switchRef(input),
    deleteLocalBranch: (input) => core.deleteLocalBranch(input),
    renameBranch: (input) => core.renameBranch(input),
    hasCommit: (input) =>
      core
        .execute({
          operation: "GitVcsDriver.hasCommit",
          cwd: input.cwd,
          args: ["rev-parse", "--verify", "--quiet", `${input.refName}^{commit}`],
          allowNonZeroExit: true,
        })
        .pipe(Effect.map((result) => result.exitCode === 0)),
    hasRefNamed: (input) =>
      // Pattern characters would widen the ref match.
      /[*?[\\]/.test(input.refName)
        ? Effect.succeed(false)
        : core
            .execute({
              operation: "GitVcsDriver.hasRefNamed",
              cwd: input.cwd,
              args: [
                "for-each-ref",
                "--count=1",
                "--format=%(refname)",
                `refs/**/${input.refName}`,
              ],
            })
            .pipe(Effect.map((result) => result.stdout.trim().length > 0)),
    resolveDefaultBranchName: (cwd, remoteName) => core.resolveDefaultBranchName(cwd, remoteName),
    resolveBranchName: (cwd, refName) => core.resolveBranchName(cwd, refName),
    readBranchBase: (cwd, branch) => core.readBranchBase(cwd, branch),

    prepareCommitContext: (cwd, filePaths, options) =>
      core.prepareCommitContext(cwd, filePaths, options),
    commit: (cwd, subject, body, options) =>
      core.commit(cwd, subject, body, options).pipe(
        Effect.catchTags({
          GitNothingToCommitError: (error) =>
            Effect.fail(
              new VcsNothingToCommitError({
                operation: error.operation,
                cwd: error.cwd,
                detail: error.detail,
              }),
            ),
        }),
      ),
    pushCurrentBranch: (cwd, fallbackBranch, options) =>
      core.pushCurrentBranch(cwd, fallbackBranch, options),
    pullCurrentBranch: (cwd) => core.pullCurrentBranch(cwd),
    readRangeContext: (cwd, baseRef) => core.readRangeContext(cwd, baseRef),
    pushHooks: (cwd) => core.pushHooks(cwd),
    resolvePushTarget: (cwd, current) => core.resolvePushTarget(cwd, current),

    createWorktree: (input, options) =>
      core.createWorktree(
        input,
        options
          ? {
              ...options,
              preparedCheckout: options.preparedCheckout as PreparedCheckout | undefined,
            }
          : undefined,
      ),
    removeWorktree: (input) => core.removeWorktree(input),
    pruneWorktrees: (input) => core.pruneWorktrees(input),
    listWorktreePaths: (cwd, include) => core.listWorktreePaths(cwd, include),
    prepareWorktreeCheckout: (cwd, refName) => core.prepareWorktreeCheckout(cwd, refName),
    updateWorktreeSubmodules: (worktreePath, options) =>
      core.updateWorktreeSubmodules(worktreePath, options),
    resolveDefaultWorktreeBaseRef: Effect.fn("GitVcsDriver.resolveDefaultWorktreeBaseRef")(
      function* (cwd) {
        const commit = yield* core.execute({
          operation: "GitVcsDriver.resolveDefaultWorktreeBaseRef",
          cwd,
          // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
          args: ["rev-parse", "--verify", "--quiet", "HEAD"],
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        });
        if (commit.exitCode === 1 || NON_REPOSITORY_FATAL.test(commit.stderr)) {
          return null;
        }
        if (commit.exitCode !== 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.resolveDefaultWorktreeBaseRef",
            command: "git rev-parse --verify --quiet HEAD",
            cwd,
            detail: commit.stderr.trim() || `git rev-parse exited with code ${commit.exitCode}`,
          });
        }
        // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
        const head = yield* core.execute({
          operation: "GitVcsDriver.resolveDefaultWorktreeBaseRef",
          cwd,
          args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        });
        if (head.exitCode === 1) return null;
        const branch = head.exitCode === 0 ? head.stdout.trim() : "";
        if (branch.length === 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.resolveDefaultWorktreeBaseRef",
            command: "git symbolic-ref --quiet --short HEAD",
            cwd,
            detail: head.stderr.trim() || `git symbolic-ref exited with code ${head.exitCode}`,
          });
        }
        return branch;
      },
    ),
    clearWorktreeCheckoutCache: core.clearWorktreeCheckoutCache,

    getReviewBranchCommits: (input) => core.getReviewBranchCommits(input),
    getReviewDiffPreview: (input) => core.getReviewDiffPreview(input),
    getReviewDiffFileContents: (input) => core.getReviewDiffFileContents(input),

    checkpoints: base.checkpoints,
    remoteHostOps,
  };
}

export const makeGitVcsDriverInstance = Effect.fn("GitVcsPlugin.make")(function* () {
  const base = yield* GitVcsDriver.makeVcsDriverShape();
  const core = yield* makeGitVcsDriverCore().pipe(Effect.provide(CheckoutCloner.layer));
  return wrapGitVcsDriverCore(core, base);
});

export const gitVcsPlugin = defineVcsPlugin({
  apiVersion: VCS_PLUGIN_API_VERSION,
  kind: "git",
  definition: gitVcsDefinition,
  make: makeGitVcsDriverInstance(),
});

export const plugin = gitVcsPlugin;
export default gitVcsPlugin;
