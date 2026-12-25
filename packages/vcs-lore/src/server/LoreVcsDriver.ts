// oxlint-disable effecttsgo/node-builtin-import -- Lore driver inspects .lore directories and hashes worktree paths directly
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullResult,
  VcsRef,
  VcsRemoveWorktreeInput,
  VcsStatusInput,
  VcsStatusResult,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
} from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffChangeType,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffFileStat,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import {
  VcsProcessExitError,
  type VcsListRemotesResult,
  type VcsListWorkspaceFilesResult,
  type VcsRepositoryIdentity,
} from "@t3tools/contracts/vcs";
import { makeFilesystemCheckpointOps } from "@t3tools/vcs-core/server/FilesystemCheckpointOps";
import {
  isPathIgnored,
  loadIgnoreRulesForRoot,
  walkWorkspaceFiles,
} from "@t3tools/vcs-core/server/ignoreMatcher";
import {
  VcsNothingToCommitError,
  type VcsCommitOptions,
  type VcsCommitResult,
  type VcsCreateWorktreeOptions,
  type VcsDriverInstance,
  type VcsFileLockOps,
  type VcsLocalStatusDetails,
  type VcsLocalStatusOptions,
  type VcsPreparedCommitContext,
  type VcsPushResult,
  type VcsRangeContext,
  type VcsRemoteStatusOptions,
} from "@t3tools/vcs-core/server/VcsDriver";
import * as VcsHost from "@t3tools/vcs-core/server/VcsHost";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { loreVcsDefinition } from "../shared/definition.ts";
import {
  parseLoreBranches,
  parseLoreBranchInfo,
  parseLoreCommitResult,
  parseLoreCompleteError,
  parseLoreConfigRemotes,
  parseLoreEvents,
  parseLoreFileDiffs,
  parseLoreHistory,
  parseLoreInstances,
  parseLoreLocks,
  parseLoreStatus,
  type LoreJsonEvent,
} from "./loreParsers.ts";

const DEFAULT_BRANCH_NAMES = new Set(["main", "master", "default", "trunk"]);
const LORE_BASE_FLAGS = ["--json", "--no-pager", "--non-interactive"] as const;
const LORE_LOCK_BUSY_EXIT_CODE = 55;
const REVIEW_DIFF_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_LIST_REFS_LIMIT = 50;

function sha256Hex(input: string): string {
  return NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function classifyLoreAction(action: string | null): ReviewDiffChangeType {
  const normalized = (action ?? "").toLowerCase();
  if (
    normalized === "add" ||
    normalized === "added" ||
    normalized === "new" ||
    normalized === "create"
  ) {
    return "new";
  }
  if (
    normalized === "delete" ||
    normalized === "deleted" ||
    normalized === "remove" ||
    normalized === "removed"
  ) {
    return "deleted";
  }
  if (
    normalized === "move" ||
    normalized === "moved" ||
    normalized === "rename" ||
    normalized === "renamed"
  ) {
    return "rename-changed";
  }
  return "change";
}

function isNothingToCommitDetail(detail: string): boolean {
  const normalized = detail.toLowerCase();
  return (
    normalized.includes("nothing to commit") ||
    normalized.includes("no staged") ||
    normalized.includes("nothing staged") ||
    normalized.includes("no changes") ||
    normalized.includes("empty commit")
  );
}

async function findLoreRoot(startCwd: string, ceilingDir?: string): Promise<string | null> {
  const normalizedCeiling = ceilingDir ? NodePath.resolve(ceilingDir) : null;
  let current = NodePath.resolve(startCwd);

  while (true) {
    const candidate = NodePath.join(current, ".lore");
    try {
      const stat = await NodeFSP.stat(candidate);
      if (stat.isDirectory()) {
        return current;
      }
    } catch {
      // Continue walking up.
    }

    if (normalizedCeiling && current === normalizedCeiling) {
      return null;
    }

    const parent = NodePath.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

async function readLoreConfigToml(rootPath: string): Promise<string | null> {
  try {
    return await NodeFSP.readFile(NodePath.join(rootPath, ".lore", "config.toml"), "utf8");
  } catch {
    return null;
  }
}

export const makeLoreVcsDriver = Effect.fn("LoreVcsDriver.make")(function* () {
  const vcsHost = yield* VcsHost.VcsHost;

  const nowFreshness = Effect.fn("LoreVcsDriver.nowFreshness")(function* () {
    const observedAt = yield* DateTime.now;
    return {
      source: "live-local" as const,
      observedAt,
      expiresAt: Option.none<DateTime.Utc>(),
    };
  });

  const runLore = Effect.fn("LoreVcsDriver.runLore")(function* (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly includeRepositoryFlag?: boolean;
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
    },
  ) {
    const includeRepo = options?.includeRepositoryFlag ?? true;
    const fullArgs: string[] = [...LORE_BASE_FLAGS];
    if (includeRepo) {
      fullArgs.push("--repository", cwd);
    }
    fullArgs.push(...args);

    const output = yield* vcsHost.recordCommandMetric(
      operation,
      vcsHost.process.run({
        operation,
        command: "lore",
        args: fullArgs,
        cwd,
        allowNonZeroExit: true,
        lane: "vcs",
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options?.maxOutputBytes !== undefined
          ? { maxOutputBytes: options.maxOutputBytes }
          : {}),
      }),
    );

    const events = parseLoreEvents(output.stdout);
    const completeError = parseLoreCompleteError(events);
    const failed = output.exitCode !== 0 || completeError !== null;

    if (!options?.allowNonZeroExit && failed) {
      const stderrText = output.stderr.trim();
      const detail =
        completeError ??
        (output.exitCode === LORE_LOCK_BUSY_EXIT_CODE
          ? "Lore repository is locked by another operation. Wait for it to finish, then try again."
          : stderrText || `lore ${args[0] ?? ""} exited with code ${output.exitCode}`);
      const normalized = `${detail}\n${stderrText}`.toLowerCase();
      const failureKind =
        normalized.includes("unauthenticated") ||
        normalized.includes("unauthorized") ||
        normalized.includes("authentication")
          ? ("authentication" as const)
          : ("command-failed" as const);
      return yield* new VcsProcessExitError({
        operation,
        command: `lore ${args[0] ?? ""}`.trim(),
        cwd,
        argumentCount: fullArgs.length,
        exitCode: output.exitCode !== 0 ? output.exitCode : 1,
        detail,
        failureKind,
        retryable: output.exitCode === LORE_LOCK_BUSY_EXIT_CODE,
        stderrLength: output.stderr.length,
        stderrTruncated: output.stderrTruncated,
      });
    }

    return { output, events };
  });

  const detectRepository: VcsDriverInstance["detectRepository"] = Effect.fn(
    "LoreVcsDriver.detectRepository",
  )(function* (cwd) {
    const rootPath = yield* Effect.promise(() => findLoreRoot(cwd, vcsHost.config.baseDir));
    if (!rootPath) return null;
    return {
      kind: "lore",
      rootPath,
      metadataPath: NodePath.join(rootPath, ".lore"),
      freshness: yield* nowFreshness(),
    } satisfies VcsRepositoryIdentity;
  });

  const isInsideWorkTree: VcsDriverInstance["isInsideWorkTree"] = (cwd) =>
    detectRepository(cwd).pipe(Effect.map((identity) => identity !== null));

  const initRepository: VcsDriverInstance["initRepository"] = Effect.fn(
    "LoreVcsDriver.initRepository",
  )(function* (input: VcsInitInput) {
    yield* runLore(
      "LoreVcsDriver.initRepository",
      input.cwd,
      ["repository", "create", "--offline"],
      {
        includeRepositoryFlag: false,
      },
    );
  });

  const listWorkspaceFiles: VcsDriverInstance["listWorkspaceFiles"] = Effect.fn(
    "LoreVcsDriver.listWorkspaceFiles",
  )(function* (cwd) {
    const walked = yield* Effect.promise(() =>
      walkWorkspaceFiles({
        rootDir: cwd,
        metadataDirNames: loreVcsDefinition.metadataDirNames,
        ignoreFileNames: loreVcsDefinition.ignoreFileNames,
      }),
    );
    return {
      paths: walked.paths,
      truncated: walked.truncated,
      freshness: yield* nowFreshness(),
    } satisfies VcsListWorkspaceFilesResult;
  });

  const listRemotes: VcsDriverInstance["listRemotes"] = Effect.fn("LoreVcsDriver.listRemotes")(
    function* (cwd) {
      const identity = yield* detectRepository(cwd);
      const freshness = yield* nowFreshness();
      if (!identity) {
        return { remotes: [], freshness } satisfies VcsListRemotesResult;
      }
      const configToml = yield* Effect.promise(() => readLoreConfigToml(identity.rootPath));
      if (!configToml) {
        return { remotes: [], freshness } satisfies VcsListRemotesResult;
      }
      const parsed = parseLoreConfigRemotes(configToml);
      return {
        remotes: parsed.map((entry, index) => ({
          name: entry.name,
          url: entry.url,
          pushUrl: Option.none(),
          isPrimary: index === 0 || entry.name === "origin",
        })),
        freshness,
      } satisfies VcsListRemotesResult;
    },
  );

  const filterIgnoredPaths: VcsDriverInstance["filterIgnoredPaths"] = Effect.fn(
    "LoreVcsDriver.filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) return [];
    const identity = yield* detectRepository(cwd);
    const rootDir = identity?.rootPath ?? cwd;
    const rules = yield* Effect.promise(() =>
      loadIgnoreRulesForRoot(rootDir, loreVcsDefinition.ignoreFileNames),
    );
    return relativePaths.filter((relPath) => !isPathIgnored(relPath, false, rules));
  });

  const execute: NonNullable<VcsDriverInstance["execute"]> = (input) =>
    vcsHost.recordCommandMetric(
      input.operation,
      vcsHost.process.run({
        ...input,
        command: "lore",
        lane: "vcs",
      }),
    );

  const readDefaultBranchFor = Effect.fn("LoreVcsDriver.readDefaultBranch")(function* (
    cwd: string,
    currentBranch: string | null,
  ) {
    if (currentBranch && DEFAULT_BRANCH_NAMES.has(currentBranch)) {
      return currentBranch;
    }
    const branchInfoRes = yield* runLore("LoreVcsDriver.branchInfo", cwd, ["branch", "info"], {
      allowNonZeroExit: true,
    }).pipe(Effect.orElseSucceed(() => null));
    const info = branchInfoRes ? parseLoreBranchInfo(branchInfoRes.events) : null;
    if (info && info.parent === null && info.name) {
      return info.name;
    }
    if (info?.parent) {
      return info.parent;
    }
    return "main";
  });

  const statusDetailsLocal: VcsDriverInstance["statusDetailsLocal"] = Effect.fn(
    "LoreVcsDriver.statusDetailsLocal",
  )(function* (cwd: string, options?: VcsLocalStatusOptions) {
    const identity = yield* detectRepository(cwd);
    if (!identity) {
      return {
        isRepo: false,
        hasOriginRemote: false,
        isDefaultBranch: false,
        branch: null,
        upstreamRef: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
      } satisfies VcsLocalStatusDetails;
    }

    const { events } = yield* runLore("LoreVcsDriver.status", cwd, ["status", "--scan"]);
    const parsed = parseLoreStatus(events);
    const rev = parsed.revision;

    const branch = rev?.branchName ?? null;
    const headSha = rev?.revision ?? rev?.revisionLocal ?? undefined;
    const remotesResult = yield* listRemotes(cwd).pipe(
      Effect.orElseSucceed(() => ({ remotes: [] })),
    );
    const hasOriginRemote = (rev?.remoteAvailable ?? false) || remotesResult.remotes.length > 0;
    const hasUpstream = rev?.remoteBranchExist ?? false;
    const upstreamRef = hasUpstream && branch ? `origin/${branch}` : null;

    const aheadCount = rev?.isLocalAhead
      ? Math.max(1, (rev.revisionLocalNumber ?? 1) - (rev.revisionRemoteNumber ?? 0))
      : 0;
    const behindCount = rev?.isRemoteAhead
      ? Math.max(1, (rev.revisionRemoteNumber ?? 1) - (rev.revisionLocalNumber ?? 0))
      : 0;

    const isDefaultBranch =
      branch !== null &&
      (DEFAULT_BRANCH_NAMES.has(branch) ||
        (yield* readDefaultBranchFor(cwd, branch).pipe(
          Effect.map((defaultBranch) => defaultBranch === branch),
          Effect.orElseSucceed(() => false),
        )));

    const diffStatsByPath = new Map<string, { insertions: number; deletions: number }>();
    if (options?.includeNumstat !== false && parsed.files.length > 0) {
      const diffRes = yield* runLore("LoreVcsDriver.statusDiff", cwd, ["diff"], {
        allowNonZeroExit: true,
        maxOutputBytes: 4 * 1024 * 1024,
      }).pipe(Effect.orElseSucceed(() => null));
      if (diffRes) {
        for (const diffEntry of parseLoreFileDiffs(diffRes.events)) {
          diffStatsByPath.set(diffEntry.path, {
            insertions: diffEntry.insertions,
            deletions: diffEntry.deletions,
          });
        }
      }
    }

    let totalInsertions = 0;
    let totalDeletions = 0;
    const files = parsed.files.map((file) => {
      const stats = diffStatsByPath.get(file.path) ?? { insertions: 0, deletions: 0 };
      totalInsertions += stats.insertions;
      totalDeletions += stats.deletions;
      return {
        path: file.path,
        insertions: stats.insertions,
        deletions: stats.deletions,
      };
    });

    const summaryTotal =
      parsed.summary.adds +
      parsed.summary.deletes +
      parsed.summary.modifies +
      parsed.summary.moves +
      parsed.summary.copies;
    const hasWorkingTreeChanges =
      files.length > 0 ||
      summaryTotal > 0 ||
      (rev?.revisionStaged !== null && rev?.revisionStaged !== undefined);

    return {
      isRepo: true,
      hasOriginRemote,
      isDefaultBranch,
      branch,
      ...(headSha ? { headSha } : {}),
      upstreamRef,
      hasWorkingTreeChanges,
      workingTree: {
        rootPath: identity.rootPath,
        files,
        fileCount: files.length,
        insertions: totalInsertions,
        deletions: totalDeletions,
      },
      hasUpstream,
      aheadCount,
      behindCount,
      aheadOfDefaultCount: isDefaultBranch ? 0 : aheadCount,
    } satisfies VcsLocalStatusDetails;
  });

  const statusDetailsRemote: VcsDriverInstance["statusDetailsRemote"] = Effect.fn(
    "LoreVcsDriver.statusDetailsRemote",
  )(function* (cwd: string, _options?: VcsRemoteStatusOptions) {
    const identity = yield* detectRepository(cwd);
    if (!identity) {
      return {
        isRepo: false,
        hasPrimaryRemote: false,
        defaultBranch: null,
        isDefaultBranch: false,
        branch: null,
        upstreamRef: null,
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
      };
    }

    const { events } = yield* runLore("LoreVcsDriver.statusRemote", cwd, [
      "status",
      "--revision-only",
    ]);
    const parsed = parseLoreStatus(events);
    const rev = parsed.revision;
    const branch = rev?.branchName ?? null;
    const defaultBranch = yield* readDefaultBranchFor(cwd, branch);
    const isDefaultBranch = branch !== null && branch === defaultBranch;
    const remotesResult = yield* listRemotes(cwd).pipe(
      Effect.orElseSucceed(() => ({ remotes: [] })),
    );
    const hasPrimaryRemote = (rev?.remoteAvailable ?? false) || remotesResult.remotes.length > 0;
    const hasUpstream = rev?.remoteBranchExist ?? false;
    const upstreamRef = hasUpstream && branch ? `origin/${branch}` : null;
    const aheadCount = rev?.isLocalAhead
      ? Math.max(1, (rev.revisionLocalNumber ?? 1) - (rev.revisionRemoteNumber ?? 0))
      : 0;
    const behindCount = rev?.isRemoteAhead
      ? Math.max(1, (rev.revisionRemoteNumber ?? 1) - (rev.revisionLocalNumber ?? 0))
      : 0;

    return {
      isRepo: true,
      hasPrimaryRemote,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream,
      aheadCount,
      behindCount,
      aheadOfDefaultCount: isDefaultBranch ? 0 : aheadCount,
    };
  });

  const statusDetails: VcsDriverInstance["statusDetails"] = (cwd, options) =>
    statusDetailsLocal(cwd, options);

  const status: VcsDriverInstance["status"] = Effect.fn("LoreVcsDriver.status")(function* (
    input: VcsStatusInput,
  ) {
    const local = yield* statusDetailsLocal(input.cwd);
    return {
      isRepo: local.isRepo,
      vcsKind: "lore",
      capabilities: loreVcsDefinition.capabilities,
      hasPrimaryRemote: local.hasOriginRemote,
      isDefaultRef: local.isDefaultBranch,
      refName: local.branch,
      ...(local.headSha ? { headSha: local.headSha } : {}),
      hasWorkingTreeChanges: local.hasWorkingTreeChanges,
      workingTree: local.workingTree,
      ...(local.branchChanges ? { branchChanges: local.branchChanges } : {}),
      hasUpstream: local.hasUpstream,
      aheadCount: local.aheadCount,
      behindCount: local.behindCount,
      aheadOfDefaultCount: local.aheadOfDefaultCount,
      pr: null,
    } satisfies VcsStatusResult;
  });

  const readCurrentBranch: VcsDriverInstance["readCurrentBranch"] = (cwd) =>
    statusDetailsLocal(cwd, { includeNumstat: false }).pipe(Effect.map((s) => s.branch));

  const readNonDefaultBranch: VcsDriverInstance["readNonDefaultBranch"] = (cwd) =>
    statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
      Effect.map((s) => (s.isDefaultBranch ? null : s.branch)),
    );

  const headWatchPath: NonNullable<VcsDriverInstance["headWatchPath"]> = (cwd) =>
    detectRepository(cwd).pipe(
      Effect.flatMap((identity) => {
        if (!identity) return Effect.succeed(null);
        const instanceFile = NodePath.join(identity.rootPath, ".lore", "instance");
        return Effect.promise(async () => {
          try {
            await NodeFSP.stat(instanceFile);
            return instanceFile;
          } catch {
            return NodePath.join(identity.rootPath, ".lore");
          }
        });
      }),
      Effect.orElseSucceed(() => null),
    );

  const listRefs: VcsDriverInstance["listRefs"] = Effect.fn("LoreVcsDriver.listRefs")(function* (
    input: VcsListRefsInput,
  ) {
    const identity = yield* detectRepository(input.cwd);
    if (!identity) {
      return {
        vcsKind: "lore",
        isAtRepositoryRoot: false,
        refs: [],
        isRepo: false,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      } satisfies VcsListRefsResult;
    }

    const refKind = input.refKind ?? "all";
    const localResult = yield* runLore("LoreVcsDriver.listRefs", input.cwd, ["branch", "list"]);
    let entries = [...parseLoreBranches(localResult.events)];

    if (refKind !== "local") {
      const remoteResult = yield* runLore(
        "LoreVcsDriver.listRefs.remote",
        input.cwd,
        ["branch", "list", "--remote"],
        { allowNonZeroExit: true },
      ).pipe(Effect.orElseSucceed(() => null));
      if (remoteResult) {
        const localNames = new Set(entries.map((e) => e.name));
        for (const remoteEntry of parseLoreBranches(remoteResult.events)) {
          if (refKind === "remote" || !localNames.has(remoteEntry.name)) {
            entries.push({ ...remoteEntry, location: "remote", isCurrent: false });
          }
        }
      }
    }

    if (refKind === "local") {
      entries = entries.filter((e) => e.location === "local");
    } else if (refKind === "remote") {
      entries = entries.filter((e) => e.location === "remote");
    }

    const instancesRes = yield* runLore(
      "LoreVcsDriver.listRefs.instances",
      input.cwd,
      ["repository", "instance", "list"],
      { allowNonZeroExit: true },
    ).pipe(Effect.orElseSucceed(() => null));
    const branchToInstance = new Map<string, string>();
    if (instancesRes) {
      for (const instance of parseLoreInstances(instancesRes.events)) {
        if (!instance.stale && instance.branchName) {
          branchToInstance.set(instance.branchName, instance.path);
        }
      }
    }

    const queryLower = input.query?.trim().toLowerCase() ?? "";
    const filtered = queryLower
      ? entries.filter((e) => e.name.toLowerCase().includes(queryLower))
      : entries;

    const cursor = input.cursor ?? 0;
    const limit = input.limit ?? DEFAULT_LIST_REFS_LIMIT;
    const page = filtered.slice(cursor, cursor + limit);
    const nextCursor = cursor + page.length < filtered.length ? cursor + page.length : null;
    const remotesRes = yield* listRemotes(input.cwd).pipe(
      Effect.orElseSucceed(() => ({ remotes: [] })),
    );

    const refs: VcsRef[] = page.map((entry) => ({
      name: entry.name,
      ...(entry.location === "remote" ? { isRemote: true, remoteName: "origin" } : {}),
      current: entry.isCurrent,
      isDefault: DEFAULT_BRANCH_NAMES.has(entry.name),
      worktreePath: branchToInstance.get(entry.name) ?? null,
    }));

    return {
      vcsKind: "lore",
      isAtRepositoryRoot: NodePath.resolve(input.cwd) === NodePath.resolve(identity.rootPath),
      refs,
      isRepo: true,
      hasPrimaryRemote: remotesRes.remotes.length > 0,
      nextCursor,
      totalCount: filtered.length,
    } satisfies VcsListRefsResult;
  });

  const listLocalBranchNames: VcsDriverInstance["listLocalBranchNames"] = Effect.fn(
    "LoreVcsDriver.listLocalBranchNames",
  )(function* (cwd) {
    const { events } = yield* runLore("LoreVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "list",
    ]);
    return parseLoreBranches(events)
      .filter((entry) => entry.location === "local")
      .map((entry) => entry.name);
  });

  const createRef: VcsDriverInstance["createRef"] = Effect.fn("LoreVcsDriver.createRef")(function* (
    input: VcsCreateRefInput & { readonly startPoint?: string },
  ) {
    const createArgs = ["branch", "create", input.refName];
    yield* runLore("LoreVcsDriver.createRef", input.cwd, createArgs);
    if (input.switchRef !== false) {
      yield* runLore("LoreVcsDriver.createRef.switch", input.cwd, [
        "branch",
        "switch",
        input.refName,
      ]);
    }
    return { refName: input.refName } satisfies VcsCreateRefResult;
  });

  const switchRef: VcsDriverInstance["switchRef"] = Effect.fn("LoreVcsDriver.switchRef")(function* (
    input: VcsSwitchRefInput,
  ) {
    yield* runLore("LoreVcsDriver.switchRef", input.cwd, ["branch", "switch", input.refName]);
    const current = yield* readCurrentBranch(input.cwd).pipe(
      Effect.orElseSucceed(() => input.refName),
    );
    return { refName: current } satisfies VcsSwitchRefResult;
  });

  const deleteLocalBranch: NonNullable<VcsDriverInstance["deleteLocalBranch"]> = Effect.fn(
    "LoreVcsDriver.deleteLocalBranch",
  )(function* (input) {
    yield* runLore("LoreVcsDriver.deleteLocalBranch", input.cwd, [
      "branch",
      "archive",
      input.refName,
    ]);
  });

  const hasRefNamed: NonNullable<VcsDriverInstance["hasRefNamed"]> = Effect.fn(
    "LoreVcsDriver.hasRefNamed",
  )(function* (input) {
    const names = yield* listLocalBranchNames(input.cwd).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    if (names.includes(input.refName)) return true;
    const infoRes = yield* runLore(
      "LoreVcsDriver.hasRefNamed",
      input.cwd,
      ["branch", "info", input.refName],
      { allowNonZeroExit: true },
    ).pipe(Effect.orElseSucceed(() => null));
    return (
      infoRes !== null &&
      infoRes.output.exitCode === 0 &&
      parseLoreBranchInfo(infoRes.events) !== null
    );
  });

  const hasCommit: NonNullable<VcsDriverInstance["hasCommit"]> = Effect.fn(
    "LoreVcsDriver.hasCommit",
  )(function* (input) {
    const res = yield* runLore(
      "LoreVcsDriver.hasCommit",
      input.cwd,
      ["revision", "info", input.refName],
      { allowNonZeroExit: true },
    ).pipe(Effect.orElseSucceed(() => null));
    if (res !== null && res.output.exitCode === 0 && parseLoreCompleteError(res.events) === null) {
      return true;
    }
    return yield* hasRefNamed(input);
  });

  const readBranchBase: NonNullable<VcsDriverInstance["readBranchBase"]> = Effect.fn(
    "LoreVcsDriver.readBranchBase",
  )(function* (cwd, branch) {
    const res = yield* runLore("LoreVcsDriver.readBranchBase", cwd, ["branch", "info", branch], {
      allowNonZeroExit: true,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!res) return null;
    return parseLoreBranchInfo(res.events)?.parent ?? null;
  });

  const prepareCommitContext: NonNullable<VcsDriverInstance["prepareCommitContext"]> = Effect.fn(
    "LoreVcsDriver.prepareCommitContext",
  )(function* (
    cwd: string,
    filePaths?: readonly string[],
    options?: { readonly includePatch?: boolean },
  ) {
    const { events } = yield* runLore("LoreVcsDriver.prepareCommitContext.status", cwd, [
      "status",
      "--scan",
    ]);
    const parsed = parseLoreStatus(events);
    const relevantFiles =
      filePaths && filePaths.length > 0
        ? parsed.files.filter((f) => filePaths.includes(f.path))
        : parsed.files;
    if (relevantFiles.length === 0) {
      return null;
    }

    const stagedSummary = relevantFiles
      .map((file) => `${file.action.padEnd(8)} ${file.path}`)
      .join("\n");

    let stagedPatch = "";
    if (options?.includePatch !== false) {
      const diffArgs = filePaths && filePaths.length > 0 ? ["diff", ...filePaths] : ["diff"];
      const diffRes = yield* runLore("LoreVcsDriver.prepareCommitContext.diff", cwd, diffArgs, {
        allowNonZeroExit: true,
        maxOutputBytes: 2 * 1024 * 1024,
      }).pipe(Effect.orElseSucceed(() => null));
      if (diffRes) {
        stagedPatch = parseLoreFileDiffs(diffRes.events)
          .map((entry) => entry.patch)
          .filter(Boolean)
          .join("\n");
      }
    }

    return { stagedSummary, stagedPatch } satisfies VcsPreparedCommitContext;
  });

  const commit: NonNullable<VcsDriverInstance["commit"]> = Effect.fn("LoreVcsDriver.commit")(
    function* (cwd: string, subject: string, body: string, options?: VcsCommitOptions) {
      if (options?.expectedBranch) {
        const currentBranch = yield* readCurrentBranch(cwd);
        if (currentBranch !== options.expectedBranch) {
          return yield* new VcsProcessExitError({
            operation: "LoreVcsDriver.commit",
            command: "lore commit",
            cwd,
            exitCode: 1,
            detail: `Expected branch "${options.expectedBranch}" but checkout is on "${currentBranch ?? "(none)"}".`,
            failureKind: "command-failed",
          });
        }
      }

      const stageArgs =
        options?.stage?.filePaths && options.stage.filePaths.length > 0
          ? ["stage", ...options.stage.filePaths]
          : ["stage", "--scan", "."];
      const timeoutOptions =
        options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
      yield* runLore("LoreVcsDriver.commit.stage", cwd, stageArgs, timeoutOptions);

      const message =
        body.trim().length > 0 ? `${subject.trim()}\n\n${body.trim()}` : subject.trim();
      const { events } = yield* runLore(
        "LoreVcsDriver.commit",
        cwd,
        ["commit", message],
        timeoutOptions,
      ).pipe(
        Effect.catchTags({
          VcsProcessExitError: (error) => {
            if (isNothingToCommitDetail(error.detail)) {
              return Effect.fail(
                new VcsNothingToCommitError({
                  operation: "LoreVcsDriver.commit",
                  cwd,
                  detail: error.detail,
                }),
              );
            }
            return Effect.fail(error);
          },
        }),
      );

      const commitEvent = parseLoreCommitResult(events);
      const commitSha =
        commitEvent?.revision ??
        (yield* statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
          Effect.map((s) => s.headSha ?? "HEAD"),
          Effect.orElseSucceed(() => "HEAD"),
        ));

      return { commitSha } satisfies VcsCommitResult;
    },
  );

  const pushCurrentBranch: NonNullable<VcsDriverInstance["pushCurrentBranch"]> = Effect.fn(
    "LoreVcsDriver.pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const current = yield* statusDetailsLocal(cwd, { includeNumstat: false });
    const branch = current.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new VcsProcessExitError({
        operation: "LoreVcsDriver.pushCurrentBranch",
        command: "lore push",
        cwd,
        exitCode: 1,
        detail: "Cannot push: no active Lore branch.",
        failureKind: "command-failed",
      });
    }
    if (options?.expectedBranch && branch !== options.expectedBranch) {
      return yield* new VcsProcessExitError({
        operation: "LoreVcsDriver.pushCurrentBranch",
        command: "lore push",
        cwd,
        exitCode: 1,
        detail: `Expected branch "${options.expectedBranch}" but checkout is on "${branch}".`,
        failureKind: "command-failed",
      });
    }
    if (current.hasUpstream && current.aheadCount === 0) {
      return {
        status: "skipped_up_to_date",
        branch,
        upstreamBranch: branch,
      } satisfies VcsPushResult;
    }

    yield* runLore("LoreVcsDriver.pushCurrentBranch", cwd, ["push", branch]);
    return {
      status: "pushed",
      branch,
      upstreamBranch: branch,
      pushRemote: "origin",
      setUpstream: !current.hasUpstream,
    } satisfies VcsPushResult;
  });

  const pullCurrentBranch: NonNullable<VcsDriverInstance["pullCurrentBranch"]> = Effect.fn(
    "LoreVcsDriver.pullCurrentBranch",
  )(function* (cwd) {
    const current = yield* statusDetailsLocal(cwd, { includeNumstat: false });
    const refName = current.branch ?? "main";
    if (current.hasUpstream && current.behindCount === 0) {
      return {
        status: "skipped_up_to_date",
        refName,
        upstreamRef: current.upstreamRef,
      } satisfies VcsPullResult;
    }

    yield* runLore("LoreVcsDriver.pullCurrentBranch", cwd, ["sync", "--forward-changes"]);
    return {
      status: "pulled",
      refName,
      upstreamRef: current.upstreamRef,
    } satisfies VcsPullResult;
  });

  const readRangeContext: NonNullable<VcsDriverInstance["readRangeContext"]> = Effect.fn(
    "LoreVcsDriver.readRangeContext",
  )(function* (cwd, baseRef) {
    const currentBranch = (yield* readCurrentBranch(cwd)) ?? "main";
    const historyRes = yield* runLore("LoreVcsDriver.readRangeContext.history", cwd, [
      "history",
      "25",
    ]).pipe(
      Effect.orElseSucceed(() => ({ output: null, events: [] as ReadonlyArray<LoreJsonEvent> })),
    );
    const history = parseLoreHistory(historyRes.events);
    const commitSummary = history.map((h) => `${h.shortSha} ${h.subject}`).join("\n");

    const diffRes = yield* runLore(
      "LoreVcsDriver.readRangeContext.diff",
      cwd,
      ["branch", "diff", "--file-diff", baseRef, currentBranch],
      { allowNonZeroExit: true, maxOutputBytes: 2 * 1024 * 1024 },
    ).pipe(Effect.orElseSucceed(() => null));
    const diffs = diffRes ? parseLoreFileDiffs(diffRes.events) : [];
    const diffSummary = diffs.map((d) => `${d.path} (+${d.insertions} -${d.deletions})`).join("\n");
    const diffPatch = diffs
      .map((d) => d.patch)
      .filter(Boolean)
      .join("\n");

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    } satisfies VcsRangeContext;
  });

  const createWorktree: NonNullable<VcsDriverInstance["createWorktree"]> = Effect.fn(
    "LoreVcsDriver.createWorktree",
  )(function* (input: VcsCreateWorktreeInput, options?: VcsCreateWorktreeOptions) {
    const identity = yield* detectRepository(input.cwd);
    if (!identity) {
      return yield* new VcsProcessExitError({
        operation: "LoreVcsDriver.createWorktree",
        command: "lore repository instance clone",
        cwd: input.cwd,
        exitCode: 1,
        detail: `Cannot create a Lore instance from "${input.cwd}" because it is not inside a Lore repository.`,
        failureKind: "command-failed",
      });
    }

    const targetBranch = input.newRefName ?? input.refName;
    let targetPath: string;
    if (input.path !== null) {
      targetPath = input.path;
    } else {
      const parentDir = vcsHost.resolveWorktreesDirectory(options?.worktreesDirectory ?? "");
      if (parentDir === null) {
        return yield* new VcsProcessExitError({
          operation: "LoreVcsDriver.createWorktree",
          command: "lore repository instance clone",
          cwd: input.cwd,
          exitCode: 1,
          detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine.`,
          failureKind: "command-failed",
        });
      }
      const repoName = NodePath.basename(NodePath.resolve(identity.rootPath));
      const nowMs = yield* Clock.currentTimeMillis;
      const hashHex = sha256Hex(`${identity.rootPath}\0${targetBranch}\0${nowMs}`);
      const slug = targetBranch.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 23) || "instance";
      targetPath = NodePath.join(parentDir, repoName, `${slug}-${hashHex.slice(0, 12)}`);
    }

    yield* Effect.promise(() => NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true }));

    yield* runLore("LoreVcsDriver.createWorktree.clone", identity.rootPath, [
      "repository",
      "instance",
      "clone",
      "--allow-copy",
      targetPath,
    ]);

    if (options?.progress?.onWorktreeClaimed) {
      yield* options.progress.onWorktreeClaimed(targetPath);
    }

    if (input.newRefName) {
      yield* runLore("LoreVcsDriver.createWorktree.createBranch", targetPath, [
        "branch",
        "create",
        input.newRefName,
      ]);
      yield* runLore("LoreVcsDriver.createWorktree.switchBranch", targetPath, [
        "branch",
        "switch",
        input.newRefName,
      ]);
      if (options?.progress?.onBranchCreated) {
        yield* options.progress.onBranchCreated();
      }
    } else {
      const currentBranch = yield* readCurrentBranch(targetPath).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (currentBranch !== input.refName) {
        yield* runLore("LoreVcsDriver.createWorktree.switchBranch", targetPath, [
          "branch",
          "switch",
          input.refName,
        ]);
      }
    }

    return {
      worktree: {
        path: targetPath,
        refName: targetBranch,
      },
    } satisfies VcsCreateWorktreeResult;
  });

  const removeWorktree: NonNullable<VcsDriverInstance["removeWorktree"]> = Effect.fn(
    "LoreVcsDriver.removeWorktree",
  )(function* (input: VcsRemoveWorktreeInput & { readonly allowUntracked?: boolean }) {
    yield* runLore(
      "LoreVcsDriver.removeWorktree",
      input.path,
      ["repository", "instance", "delete"],
      { allowNonZeroExit: true },
    ).pipe(Effect.orElseSucceed(() => null));

    yield* Effect.promise(() => NodeFSP.rm(input.path, { recursive: true, force: true }));
  });

  const pruneWorktrees: NonNullable<VcsDriverInstance["pruneWorktrees"]> = Effect.fn(
    "LoreVcsDriver.pruneWorktrees",
  )(function* (input) {
    yield* runLore("LoreVcsDriver.pruneWorktrees", input.cwd, ["repository", "instance", "prune"], {
      allowNonZeroExit: true,
    }).pipe(Effect.asVoid);
  });

  const listWorktreePaths: NonNullable<VcsDriverInstance["listWorktreePaths"]> = Effect.fn(
    "LoreVcsDriver.listWorktreePaths",
  )(function* (cwd, include) {
    const { events } = yield* runLore("LoreVcsDriver.listWorktreePaths", cwd, [
      "repository",
      "instance",
      "list",
    ]);
    return parseLoreInstances(events)
      .filter((entry) => !entry.stale && (include ? include(entry.path) : true))
      .map((entry) => entry.path);
  });

  const getReviewBranchCommits: NonNullable<VcsDriverInstance["getReviewBranchCommits"]> =
    Effect.fn("LoreVcsDriver.getReviewBranchCommits")(function* (input: ReviewBranchCommitsInput) {
      const limit = 100;
      const { events } = yield* runLore("LoreVcsDriver.getReviewBranchCommits", input.cwd, [
        "history",
        String(limit + 1),
      ]);
      const entries = parseLoreHistory(events);
      const truncated = entries.length > limit;
      return {
        commits: entries.slice(0, limit).map((entry) => ({
          sha: entry.sha,
          subject: entry.subject,
          committedAt: entry.committedAt ?? "1970-01-01T00:00:00.000Z",
        })),
        truncated,
      } satisfies ReviewBranchCommitsResult;
    });

  const getReviewDiffPreview: NonNullable<VcsDriverInstance["getReviewDiffPreview"]> = Effect.fn(
    "LoreVcsDriver.getReviewDiffPreview",
  )(function* (input: ReviewDiffPreviewInput) {
    const generatedAt = yield* DateTime.now;
    const sources: ReviewDiffPreviewSource[] = [];
    const currentBranch = yield* readCurrentBranch(input.cwd).pipe(
      Effect.orElseSucceed(() => null),
    );

    const buildSource = (
      id: string,
      kind: ReviewDiffPreviewSource["kind"],
      title: string,
      baseRef: string | null,
      headRef: string | null,
      diffs: ReturnType<typeof parseLoreFileDiffs>,
      truncated: boolean,
    ): ReviewDiffPreviewSource => {
      const files: ReviewDiffFileStat[] = diffs.map((d) => ({
        path: d.path,
        previousPath: null,
        changeType: classifyLoreAction(d.action),
        additions: d.insertions,
        deletions: d.deletions,
      }));
      const diff = input.metadataOnly
        ? ""
        : diffs
            .map((d) => d.patch)
            .filter(Boolean)
            .join("\n");
      const diffHash = sha256Hex(diff || JSON.stringify(files));
      return {
        id,
        kind,
        title,
        baseRef,
        headRef,
        diff,
        diffHash,
        truncated,
        ...(input.metadataOnly ? { patchesDeferred: true } : {}),
        files,
      };
    };

    if (input.commitSha) {
      const res = yield* runLore(
        "LoreVcsDriver.getReviewDiffPreview.commit",
        input.cwd,
        ["revision", "diff", "--file-diff", input.commitSha],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_DIFF_MAX_BYTES },
      );
      const diffs = parseLoreFileDiffs(res.events);
      sources.push(
        buildSource(
          `commit:${input.commitSha}`,
          "commit",
          `Revision ${input.commitSha.slice(0, 12)}`,
          null,
          input.commitSha,
          diffs,
          res.output.stdoutTruncated,
        ),
      );
    } else {
      const wantWorkingTree = input.sourceKind === undefined || input.sourceKind === "working-tree";
      const wantBranchRange =
        (input.sourceKind === undefined || input.sourceKind === "branch-range") &&
        input.baseRef !== undefined &&
        currentBranch !== null &&
        input.baseRef !== currentBranch;

      if (wantWorkingTree) {
        const diffArgs = input.file ? ["diff", input.file.path] : ["diff"];
        const res = yield* runLore(
          "LoreVcsDriver.getReviewDiffPreview.workingTree",
          input.cwd,
          diffArgs,
          {
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_DIFF_MAX_BYTES,
          },
        );
        const diffs = parseLoreFileDiffs(res.events);
        if (diffs.length > 0 || input.sourceKind === "working-tree") {
          sources.push(
            buildSource(
              "working-tree",
              "working-tree",
              "Working Tree",
              currentBranch,
              null,
              diffs,
              res.output.stdoutTruncated,
            ),
          );
        }
      }

      if (wantBranchRange && input.baseRef && currentBranch) {
        const res = yield* runLore(
          "LoreVcsDriver.getReviewDiffPreview.branchRange",
          input.cwd,
          ["branch", "diff", "--file-diff", input.baseRef, currentBranch],
          { allowNonZeroExit: true, maxOutputBytes: REVIEW_DIFF_MAX_BYTES },
        );
        const diffs = parseLoreFileDiffs(res.events);
        if (diffs.length > 0 || input.sourceKind === "branch-range") {
          sources.push(
            buildSource(
              `branch:${input.baseRef}..${currentBranch}`,
              "branch-range",
              `${input.baseRef} → ${currentBranch}`,
              input.baseRef,
              currentBranch,
              diffs,
              res.output.stdoutTruncated,
            ),
          );
        }
      }
    }

    return {
      cwd: input.cwd,
      generatedAt,
      sources,
    } satisfies ReviewDiffPreviewResult;
  });

  const getReviewDiffFileContents: NonNullable<VcsDriverInstance["getReviewDiffFileContents"]> =
    Effect.fn("LoreVcsDriver.getReviewDiffFileContents")(function* (
      input: ReviewDiffFileContentsInput,
    ) {
      const newFullPath = NodePath.resolve(input.cwd, input.newPath);
      const newContents =
        input.changeType === "deleted"
          ? ""
          : yield* Effect.promise(async () => {
              try {
                return await NodeFSP.readFile(newFullPath, "utf8");
              } catch {
                return "";
              }
            });
      return {
        oldContents: "",
        newContents,
      } satisfies ReviewDiffFileContentsResult;
    });

  const locks: VcsFileLockOps = {
    acquire: Effect.fn("LoreVcsDriver.locks.acquire")(function* (input) {
      const args = ["lock", "acquire"];
      if (input.branch) args.push("--branch", input.branch);
      args.push(...input.paths);
      yield* runLore("LoreVcsDriver.locks.acquire", input.cwd, args);
      return {
        acquired: [...input.paths],
        alreadyOwned: [],
      };
    }),
    release: Effect.fn("LoreVcsDriver.locks.release")(function* (input) {
      const args = ["lock", "release"];
      if (input.branch) args.push("--branch", input.branch);
      args.push(...input.paths);
      yield* runLore("LoreVcsDriver.locks.release", input.cwd, args);
      return {
        released: [...input.paths],
      };
    }),
    status: Effect.fn("LoreVcsDriver.locks.status")(function* (input) {
      const args = ["lock", "status"];
      if (input.branch) args.push("--branch", input.branch);
      if (input.paths && input.paths.length > 0) args.push(...input.paths);
      const { events } = yield* runLore("LoreVcsDriver.locks.status", input.cwd, args);
      return parseLoreLocks(events);
    }),
    query: Effect.fn("LoreVcsDriver.locks.query")(function* (input) {
      const args = ["lock", "query"];
      if (input.branch) args.push("--branch", input.branch);
      if (input.owner) args.push("--owner", input.owner);
      if (input.path) args.push("--path", input.path);
      const { events } = yield* runLore("LoreVcsDriver.locks.query", input.cwd, args);
      return parseLoreLocks(events);
    }),
  };

  const checkpoints = makeFilesystemCheckpointOps({
    stateDir: vcsHost.config.stateDir,
    metadataDirNames: loreVcsDefinition.metadataDirNames,
    ignoreFileNames: loreVcsDefinition.ignoreFileNames,
    readCurrentHead: (cwd) =>
      statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
        Effect.map((s) => s.headSha ?? null),
        Effect.orElseSucceed(() => null),
      ),
  });

  const driver: VcsDriverInstance = {
    kind: "lore",
    definition: loreVcsDefinition,
    capabilities: loreVcsDefinition.capabilities,

    detectRepository,
    isInsideWorkTree,
    initRepository,
    listWorkspaceFiles,
    listRemotes,
    filterIgnoredPaths,
    execute,

    status,
    statusDetails,
    statusDetailsLocal,
    statusDetailsRemote,
    readCurrentBranch,
    readNonDefaultBranch,
    headWatchPath,

    listRefs,
    listLocalBranchNames,
    createRef,
    switchRef,
    deleteLocalBranch,
    hasCommit,
    hasRefNamed,
    readBranchBase,

    prepareCommitContext,
    commit,
    pushCurrentBranch,
    pullCurrentBranch,
    readRangeContext,

    createWorktree,
    removeWorktree,
    pruneWorktrees,
    listWorktreePaths,

    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,

    checkpoints,
    locks,
  };

  return driver;
});
