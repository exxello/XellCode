import type { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type { WorktreeSubmodules } from "@t3tools/contracts/environment";
import type {
  GitCommandError,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  VcsStatusInput,
  VcsStatusResult,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
} from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
} from "@t3tools/contracts/review";
import type {
  VcsDriverCapabilities,
  VcsDriverKind,
  VcsError,
  VcsFileLockInfo,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { VcsPluginDefinition } from "../shared/definition.ts";
import type { VcsProcessRunInput, VcsProcessRunOutput } from "./VcsHost.ts";

export const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";
export const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;

/**
 * Unified error channel for VCS driver operations.
 * Non-Git plugins fail only with `VcsError`; the Git plugin may also surface
 * `GitCommandError` to preserve granular command failure reasons for callers.
 */
export type VcsDriverError = VcsError | GitCommandError;

export class VcsNothingToCommitError extends Schema.TaggedError<VcsNothingToCommitError>()(
  "VcsNothingToCommitError",
  {
    operation: Schema.String,
    cwd: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `Nothing to commit in ${this.operation} (${this.cwd}): ${this.detail}`;
  }
}

/** A push was about to run repository hooks other than the approved ones. */
export class VcsPushHooksUnapprovedError extends Schema.TaggedError<VcsPushHooksUnapprovedError>()(
  "VcsPushHooksUnapprovedError",
  {
    files: Schema.Array(Schema.String),
    commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
    digest: Schema.String,
  },
) {
  override get message(): string {
    return "The repository's push hooks are not the ones that were approved.";
  }
}

export interface VcsCaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** Folders below `cwd` (relative, `/`-separated) that other checkpoints own, such as nested clones. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** A slow first add can prepare blobs for a future snapshot without publishing a checkpoint. */
  readonly onStagingTimeout?: (prepare: Effect.Effect<void, VcsError>) => void;
}

/**
 * A turn's range as its capture found it, so summarizing it need not re-read refs.
 */
export interface VcsCheckpointRange {
  readonly from: string;
  readonly to: string;
  readonly fromCapturedAt: string;
  readonly startHead: string;
  readonly endHead: string;
  readonly unchanged: boolean;
}

export interface VcsCaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly head: string;
  readonly seenAt?: number;
}

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  readonly excludePaths?: ReadonlyArray<string>;
}

export interface VcsDiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  readonly maxOutputBytes?: number;
  readonly filePaths?: ReadonlyArray<string>;
  readonly excludePaths?: ReadonlyArray<string>;
  readonly range?: VcsCheckpointRange;
}

export interface VcsListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly range?: VcsCheckpointRange;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface VcsCheckpointOps {
  readonly prepareCheckpoint?: (cwd: string) => Effect.Effect<void>;
  readonly captureCheckpoint: (
    input: VcsCaptureCheckpointInput,
  ) => Effect.Effect<VcsCheckpointRange | null, VcsError>;
  readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, VcsError>;
  readonly captureHeadCheckpoint: (
    input: VcsCaptureHeadCheckpointInput,
  ) => Effect.Effect<void, VcsError>;
  readonly hasCheckpointRef: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, VcsError>;
  readonly copyCheckpointRef: (
    input: Omit<VcsListAuthoredPathsInput, "range">,
  ) => Effect.Effect<boolean, VcsError>;
  readonly copyCheckpointRefIfUnchanged: (
    input: Omit<VcsListAuthoredPathsInput, "range"> & {
      readonly excludePaths?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<boolean, VcsError>;
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  readonly saveIndex: (cwd: string) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: VcsListAuthoredPathsInput,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
}

export interface VcsLocalStatusOptions {
  readonly includeDivergence?: boolean;
  readonly includeBranchChanges?: boolean;
  readonly includeNumstat?: boolean;
  readonly fullStatCheck?: boolean;
}

export interface VcsRemoteStatusOptions {
  readonly refreshUpstream?: boolean;
  readonly includeAheadOfDefault?: boolean;
  readonly requireUpstreamDivergence?: boolean;
}

export interface VcsLocalStatusDetails {
  readonly isRepo: boolean;
  readonly sourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  readonly hasOriginRemote: boolean;
  readonly isDefaultBranch: boolean;
  readonly branch: string | null;
  readonly headSha?: string;
  readonly upstreamRef: string | null;
  readonly hasWorkingTreeChanges: boolean;
  readonly workingTree: VcsStatusResult["workingTree"];
  readonly branchChanges?: VcsStatusResult["branchChanges"];
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly aheadOfDefaultCount: number;
}

export interface VcsRemoteStatusDetails {
  readonly isRepo: boolean;
  readonly hasPrimaryRemote: boolean;
  readonly defaultBranch: string | null;
  readonly isDefaultBranch: boolean;
  readonly branch: string | null;
  readonly upstreamRef: string | null;
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
  readonly behindCount: number;
  readonly aheadOfDefaultCount: number;
}

export interface VcsStatusPollResult {
  readonly inputStamp: string;
  readonly inputStampAfterLookup: Effect.Effect<string | null>;
  readonly details: VcsRemoteStatusDetails;
  readonly refsGeneration: number;
}

export interface VcsPreparedCommitContext {
  readonly stagedSummary: string;
  readonly stagedPatch: string;
}

export interface VcsCommitProgress {
  readonly onOutputLine?: (input: {
    readonly stream: "stdout" | "stderr";
    readonly text: string;
  }) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    readonly hookName: string;
    readonly exitCode: number | null;
    readonly durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface VcsCommitOptions {
  readonly timeoutMs?: number;
  readonly progress?: VcsCommitProgress;
  readonly expectedBranch?: string;
  readonly stage?: {
    readonly filePaths?: readonly string[];
    readonly unverified?: boolean;
  };
}

export interface VcsCommitResult {
  readonly commitSha: string;
  readonly indexSyncFailed?: boolean;
}

export interface VcsPushResult {
  readonly status: "pushed" | "skipped_up_to_date";
  readonly branch: string;
  readonly upstreamBranch?: string | undefined;
  readonly pushRemote?: string | undefined;
  readonly setUpstream?: boolean | undefined;
}

export interface VcsPushTarget {
  readonly remoteName: string;
  readonly branchName: string;
  readonly viaPushRemote: boolean;
}

export interface VcsPushHooks {
  readonly files: ReadonlyArray<string>;
  readonly commands: ReadonlyArray<{ readonly name: string; readonly command: string }>;
  readonly digest: string;
}

export interface VcsRangeContext {
  readonly commitSummary: string;
  readonly diffSummary: string;
  readonly diffPatch: string;
}

export interface VcsCreateWorktreeProgress {
  readonly onWorktreeClaimed?: (path: string) => Effect.Effect<void, never>;
  readonly onBranchCreated?: () => Effect.Effect<void, never>;
  readonly onCheckoutProgress?: (input: {
    readonly percent: number;
    readonly completed: number;
    readonly total: number;
  }) => Effect.Effect<void, never>;
  readonly onSubmodulesStarted?: () => Effect.Effect<void, never>;
  readonly onSubmodulesDisabled?: (input: {
    readonly source: "settings" | "t3.json";
  }) => Effect.Effect<void, never>;
  readonly onSubmoduleLine?: (line: string) => Effect.Effect<void, never>;
  readonly onSubmodulesFinished?: (input: {
    readonly ok: boolean;
    readonly detail: string | null;
  }) => Effect.Effect<void, never>;
}

/** Opaque prepared-checkout handle returned by `prepareWorktreeCheckout`. */
export type VcsPreparedCheckout = unknown;

export interface VcsCreateWorktreeOptions {
  readonly progress?: VcsCreateWorktreeProgress;
  readonly submodules?: WorktreeSubmodules | null;
  readonly worktreesDirectory?: string;
  readonly fastCheckout?: boolean;
  readonly preparedCheckout?: VcsPreparedCheckout | undefined;
  readonly refreshIndexBeforeReturning?: boolean;
}

/**
 * First-class file-locking operations for centralized / binary-first VCSes (such as Epic Lore
 * or Perforce). Absent on VCS plugins whose `capabilities.supportsFileLocks` is false.
 */
export interface VcsFileLockOps {
  readonly acquire: (input: {
    readonly cwd: string;
    readonly paths: ReadonlyArray<string>;
    readonly branch?: string;
  }) => Effect.Effect<
    { readonly acquired: ReadonlyArray<string>; readonly alreadyOwned: ReadonlyArray<string> },
    VcsError
  >;
  readonly release: (input: {
    readonly cwd: string;
    readonly paths: ReadonlyArray<string>;
    readonly branch?: string;
  }) => Effect.Effect<{ readonly released: ReadonlyArray<string> }, VcsError>;
  readonly status: (input: {
    readonly cwd: string;
    readonly paths?: ReadonlyArray<string>;
    readonly branch?: string;
  }) => Effect.Effect<ReadonlyArray<VcsFileLockInfo>, VcsError>;
  readonly query: (input: {
    readonly cwd: string;
    readonly branch?: string;
    readonly owner?: string;
    readonly path?: string;
  }) => Effect.Effect<ReadonlyArray<VcsFileLockInfo>, VcsError>;
}

/**
 * Canonical cross-machine repository identity supplied by a VCS plugin (for example,
 * a Perforce server + streams depot or a Lore server URL) so checkouts at different local
 * filesystem paths on different PCs match as the same project.
 */
export interface VcsCanonicalRepositoryIdentity {
  readonly canonicalKey: string;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly rootPath: string;
  readonly displayName?: string;
  readonly owner?: string;
  readonly name?: string;
}

export interface VcsHandoffTransfer {
  readonly vcsKind: VcsDriverKind;
  readonly ref: string;
  readonly branch?: string | null | undefined;
  readonly summary?: string | undefined;
  readonly fileCount?: number | undefined;
}

/**
 * Optional VCS-native change transfer across linked machines (for example, Perforce shelves:
 * `p4 shelve` on the source PC and `p4 unshelve` on the destination PC).
 */
export interface VcsHandoffOps {
  /** Package/shelve pending edits from `cwd`, returning `null` when there are no local changes to transfer. */
  readonly packHandoff: (input: {
    readonly cwd: string;
    readonly handoffId: string;
    readonly description?: string;
  }) => Effect.Effect<VcsHandoffTransfer | null, VcsDriverError>;
  /** Apply/unshelve a transferred handoff into `cwd` on the destination machine. */
  readonly applyHandoff: (input: {
    readonly cwd: string;
    readonly handoff: VcsHandoffTransfer;
  }) => Effect.Effect<
    { readonly worktreePath: string; readonly branch: string | null },
    VcsDriverError
  >;
}

export interface VcsWorktreeBaseRemote {
  readonly remoteName: string;
  readonly branchName: string;
}

export interface VcsRemoteTrackingCommitResult {
  readonly commitSha: string;
  readonly remoteRefName: string;
}

/**
 * Optional low-level remote/hosting operations implemented by VCS plugins that integrate with
 * change-request hosting providers (such as Git + GitHub/GitLab/Bitbucket).
 * VCSes without PR forges (such as Epic Lore) simply omit this surface.
 */
export interface VcsRemoteHostOps {
  readonly execute: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string | Uint8Array;
    readonly env?: NodeJS.ProcessEnv;
    readonly allowNonZeroExit?: boolean;
    readonly timeoutMs?: number | null;
    readonly maxOutputBytes?: number;
    readonly appendTruncationMarker?: boolean;
    readonly keepLineCallbacksAfterTruncation?: boolean;
    readonly stopAtOutputLimit?: boolean;
    readonly writesSharedConfig?: boolean;
    readonly pushes?: boolean;
    readonly raisesOomScore?: boolean;
    readonly progress?: {
      readonly onStdoutLine?: (line: string) => Effect.Effect<void, never>;
      readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
      readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
      readonly onHookFinished?: (input: {
        readonly hookName: string;
        readonly exitCode: number | null;
        readonly durationMs: number | null;
        readonly nested: boolean;
      }) => Effect.Effect<void, never>;
    };
  }) => Effect.Effect<VcsProcessRunOutput, VcsDriverError>;
  readonly readConfigValue: (
    cwd: string,
    key: string,
  ) => Effect.Effect<string | null, VcsDriverError>;
  readonly writeConfigValue: (input: {
    readonly cwd: string;
    readonly key: string;
    readonly value: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, VcsDriverError>;
  readonly resolvePublishedBranchRef: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, VcsDriverError>;
  readonly ensureRemote: (input: {
    readonly cwd: string;
    readonly preferredName: string;
    readonly url: string;
  }) => Effect.Effect<string, VcsDriverError>;
  readonly fetchRemote: (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly refName?: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly remoteExists: (input: {
    readonly cwd: string;
    readonly remoteName: string;
  }) => Effect.Effect<boolean, VcsDriverError>;
  readonly remoteBranchExists: (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, VcsDriverError>;
  readonly resolveCommit: (input: {
    readonly cwd: string;
    readonly revision: string;
  }) => Effect.Effect<{ readonly commitSha: string }, VcsDriverError>;
  readonly fetchRefIntoBranch: (input: {
    readonly cwd: string;
    readonly ref: string;
    readonly branch: string;
    readonly remoteName?: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly fetchRefCommit: (input: {
    readonly cwd: string;
    readonly ref: string;
    readonly remoteName?: string;
  }) => Effect.Effect<{ readonly commitSha: string }, VcsDriverError>;
  readonly refreshCheckedOutBranch: (input: {
    readonly cwd: string;
    readonly targetCommit: string;
    readonly branch?: string | undefined;
    readonly resetWhenHeadCommit?: string | null | undefined;
  }) => Effect.Effect<
    { readonly headCommit: string; readonly moved: boolean; readonly onTarget: boolean },
    VcsDriverError
  >;
  readonly fetchRemoteBranch: (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly remoteBranch: string;
    readonly localBranch: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly fetchRemoteTrackingBranch: (input: {
    readonly cwd: string;
    readonly remoteName: string;
    readonly remoteBranch: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly setBranchUpstream: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly remoteName: string;
    readonly remoteBranch: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly createBranch: (input: {
    readonly cwd: string;
    readonly branch: string;
    readonly startPoint: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly resolveRemoteTrackingCommit: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly fallbackRemoteName: string;
  }) => Effect.Effect<VcsRemoteTrackingCommitResult, VcsDriverError>;
  readonly resolveWorktreeBaseRemote: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<VcsWorktreeBaseRemote | null, VcsDriverError>;
  readonly fetchWorktreeBaseCommit: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly remote?: VcsWorktreeBaseRemote;
  }) => Effect.Effect<VcsRemoteTrackingCommitResult | null, VcsDriverError>;
}

/**
 * The complete VCS plugin runtime contract implemented by every VCS backend
 * (Epic Lore, Git, Jujutsu, Perforce, or any dynamically loaded third-party plugin).
 */
export interface VcsDriverInstance {
  readonly kind: VcsDriverKind;
  readonly definition: VcsPluginDefinition;
  readonly capabilities: VcsDriverCapabilities;

  readonly detectRepository: (cwd: string) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
  readonly isInsideWorkTree: (cwd: string) => Effect.Effect<boolean, VcsError>;
  readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
  readonly listWorkspaceFiles: (
    cwd: string,
  ) => Effect.Effect<VcsListWorkspaceFilesResult, VcsError>;
  readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
  readonly filterIgnoredPaths: (
    cwd: string,
    relativePaths: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
  readonly execute?: (
    input: Omit<VcsProcessRunInput, "command">,
  ) => Effect.Effect<VcsProcessRunOutput, VcsError>;

  readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, VcsDriverError>;
  readonly statusDetails: (
    cwd: string,
    options?: Pick<VcsLocalStatusOptions, "includeNumstat">,
  ) => Effect.Effect<VcsLocalStatusDetails, VcsDriverError>;
  readonly statusDetailsLocal: (
    cwd: string,
    options?: VcsLocalStatusOptions,
  ) => Effect.Effect<VcsLocalStatusDetails, VcsDriverError>;
  readonly statusDetailsRemote: (
    cwd: string,
    options?: VcsRemoteStatusOptions,
  ) => Effect.Effect<VcsRemoteStatusDetails, VcsDriverError>;
  readonly readCurrentBranch: (cwd: string) => Effect.Effect<string | null, VcsDriverError>;
  readonly readNonDefaultBranch: (cwd: string) => Effect.Effect<string | null, VcsDriverError>;
  /** Path on disk whose modification signals a branch/revision switch (for example `.git/HEAD` or `.lore/instance`). */
  readonly headWatchPath?: (cwd: string) => Effect.Effect<string | null>;
  readonly readStatusRefreshRefs?: (cwd: string) => Effect.Effect<string | null>;
  readonly readStatusPoll?: (
    cwd: string,
    branch: string | null,
    refreshUpstream: boolean,
  ) => Effect.Effect<VcsStatusPollResult | null>;
  readonly readRefSnapshot?: (cwd: string, refs?: string) => Effect.Effect<string | null>;
  readonly invalidateRefs?: (cwd: string) => Effect.Effect<void>;

  readonly listRefs: (input: VcsListRefsInput) => Effect.Effect<VcsListRefsResult, VcsDriverError>;
  readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], VcsDriverError>;
  readonly createRef: (
    input: VcsCreateRefInput & { readonly startPoint?: string },
  ) => Effect.Effect<VcsCreateRefResult, VcsDriverError>;
  readonly switchRef: (
    input: VcsSwitchRefInput,
  ) => Effect.Effect<VcsSwitchRefResult, VcsDriverError>;
  readonly deleteLocalBranch?: (input: {
    readonly cwd: string;
    readonly refName: string;
    readonly force?: boolean;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly renameBranch?: (input: {
    readonly exactName?: boolean;
    readonly cwd: string;
    readonly oldBranch: string;
    readonly newBranch: string;
  }) => Effect.Effect<{ readonly branch: string }, VcsDriverError>;
  readonly hasCommit?: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, VcsDriverError>;
  readonly hasRefNamed?: (input: {
    readonly cwd: string;
    readonly refName: string;
  }) => Effect.Effect<boolean, VcsDriverError>;
  readonly resolveDefaultBranchName?: (
    cwd: string,
    remoteName: string,
  ) => Effect.Effect<string | null, VcsDriverError>;
  readonly resolveBranchName?: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<string | null, VcsDriverError>;
  readonly readBranchBase?: (
    cwd: string,
    branch: string,
  ) => Effect.Effect<string | null, VcsDriverError>;

  readonly prepareCommitContext?: (
    cwd: string,
    filePaths?: readonly string[],
    options?: { readonly includePatch?: boolean },
  ) => Effect.Effect<VcsPreparedCommitContext | null, VcsDriverError>;
  readonly commit?: (
    cwd: string,
    subject: string,
    body: string,
    options?: VcsCommitOptions,
  ) => Effect.Effect<VcsCommitResult, VcsDriverError | VcsNothingToCommitError>;
  readonly pushCurrentBranch?: (
    cwd: string,
    fallbackBranch: string | null,
    options?: {
      readonly remoteName?: string | null;
      readonly expectedBranch?: string | undefined;
    },
  ) => Effect.Effect<VcsPushResult, VcsDriverError>;
  readonly pullCurrentBranch?: (cwd: string) => Effect.Effect<VcsPullResult, VcsDriverError>;
  readonly readRangeContext?: (
    cwd: string,
    baseRef: string,
  ) => Effect.Effect<VcsRangeContext, VcsDriverError>;
  readonly pushHooks?: (cwd: string) => Effect.Effect<VcsPushHooks | null, VcsDriverError>;
  readonly resolvePushTarget?: (
    cwd: string,
    current: { readonly branch: string; readonly hasUpstream: boolean },
  ) => Effect.Effect<VcsPushTarget | null, VcsDriverError>;

  readonly createWorktree?: (
    input: VcsCreateWorktreeInput,
    options?: VcsCreateWorktreeOptions,
  ) => Effect.Effect<VcsCreateWorktreeResult, VcsDriverError>;
  readonly removeWorktree?: (
    input: VcsRemoveWorktreeInput & { readonly allowUntracked?: boolean },
  ) => Effect.Effect<void, VcsDriverError>;
  readonly pruneWorktrees?: (input: {
    readonly cwd: string;
    readonly path: string;
    readonly branch?: string;
  }) => Effect.Effect<void, VcsDriverError>;
  readonly listWorktreePaths?: (
    cwd: string,
    include?: (worktree: string) => boolean,
  ) => Effect.Effect<string[], VcsDriverError>;
  readonly prepareWorktreeCheckout?: (
    cwd: string,
    refName: string,
  ) => Effect.Effect<VcsPreparedCheckout, never, Scope.Scope>;
  readonly updateWorktreeSubmodules?: (
    worktreePath: string,
    options?: Pick<VcsCreateWorktreeOptions, "progress" | "submodules">,
  ) => Effect.Effect<void>;
  readonly resolveDefaultWorktreeBaseRef?: (
    cwd: string,
  ) => Effect.Effect<string | null, VcsDriverError>;
  readonly clearWorktreeCheckoutCache?: Effect.Effect<void>;

  readonly getReviewBranchCommits?: (
    input: ReviewBranchCommitsInput,
  ) => Effect.Effect<ReviewBranchCommitsResult, VcsDriverError>;
  readonly getReviewDiffPreview?: (
    input: ReviewDiffPreviewInput,
  ) => Effect.Effect<ReviewDiffPreviewResult, VcsDriverError>;
  readonly getReviewDiffFileContents?: (
    input: ReviewDiffFileContentsInput,
  ) => Effect.Effect<ReviewDiffFileContentsResult, VcsDriverError>;

  readonly resolveRepositoryIdentity?: (
    cwd: string,
  ) => Effect.Effect<VcsCanonicalRepositoryIdentity | null, VcsError>;
  readonly checkpoints?: VcsCheckpointOps;
  readonly locks?: VcsFileLockOps;
  readonly handoff?: VcsHandoffOps;
  readonly remoteHostOps?: VcsRemoteHostOps;
}

export class VcsDriver extends Context.Service<VcsDriver, VcsDriverInstance>()(
  "@t3tools/vcs-core/server/VcsDriver",
) {}
