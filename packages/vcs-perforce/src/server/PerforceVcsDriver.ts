// oxlint-disable effecttsgo/node-builtin-import -- Perforce driver walks for .p4config markers, reads local files for diffs, and hashes diff previews
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsInitInput,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullResult,
  VcsRef,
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
  type VcsFileLockInfo,
  type VcsListRemotesResult,
  type VcsListWorkspaceFilesResult,
  type VcsRepositoryIdentity,
} from "@t3tools/contracts/vcs";
import { makeFilesystemCheckpointOps } from "@t3tools/vcs-core/server/FilesystemCheckpointOps";
import {
  DEFAULT_CHECKPOINT_IGNORED_DIR_NAMES,
  isPathIgnored,
  loadIgnoreRulesForRoot,
  walkWorkspaceFiles,
} from "@t3tools/vcs-core/server/ignoreMatcher";
import {
  VcsNothingToCommitError,
  type VcsCanonicalRepositoryIdentity,
  type VcsCommitOptions,
  type VcsCommitResult,
  type VcsDriverInstance,
  type VcsFileLockOps,
  type VcsHandoffOps,
  type VcsLocalStatusDetails,
  type VcsLocalStatusOptions,
  type VcsPreparedCommitContext,
  type VcsPushResult,
  type VcsRangeContext,
  type VcsRemoteStatusOptions,
} from "@t3tools/vcs-core/server/VcsDriver";
import * as VcsHost from "@t3tools/vcs-core/server/VcsHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { perforceVcsDefinition } from "../shared/definition.ts";
import {
  buildPerforceCanonicalIdentity,
  extractDepotFromPath,
  extractDepotFromViews,
  formatPendingChangelistSpec,
  isPathWithinClientRoot,
  parseChangelistNumber,
  parseP4Changes,
  parseP4ClientSpec,
  parseP4Info,
  parseP4Opened,
  parseP4Status,
  parseP4Streams,
  parseP4UnifiedDiff,
  parseP4Ztag,
  resolvePerforceStreamPath,
  toRelativeRepoPath,
  type P4Info,
} from "./p4Ztag.ts";

const REVIEW_DIFF_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_LIST_REFS_LIMIT = 50;
const P4_MARKER_NAMES = [".p4config", "p4config.txt", ".p4enviro"] as const;

function sha256Hex(input: string): string {
  return NodeCrypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function classifyPerforceAction(action: string | null): ReviewDiffChangeType {
  const normalized = (action ?? "").toLowerCase();
  if (normalized === "add" || normalized === "branch" || normalized === "import") {
    return "new";
  }
  if (normalized === "delete" || normalized === "move/delete") {
    return "deleted";
  }
  if (normalized === "move/add") {
    return "rename-changed";
  }
  return "change";
}

function isUpToDateSyncOutput(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  return combined.includes("file(s) up-to-date") || combined.includes("no such file(s)");
}

function isNoFilesOutput(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  return (
    combined.includes("file(s) not opened on this client") ||
    combined.includes("no file(s) to reconcile") ||
    combined.includes("no files to submit") ||
    combined.includes("no file(s) to shelve") ||
    combined.includes("no such file(s)")
  );
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await NodeFSP.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fast local marker check so non-Perforce directories never spawn `p4 info` network probes.
 * Matches a walked-up `P4CONFIG` / `.p4config` / `.p4enviro`, explicit `P4CLIENT` / `P4PORT`,
 * or `.t3code/vcs.json` configuring `"perforce"`.
 */
async function findPerforceMarkerOrEnv(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const configuredName = env.P4CONFIG?.trim();
  const markerNames =
    configuredName && configuredName.length > 0
      ? [configuredName, ...P4_MARKER_NAMES.filter((name) => name !== configuredName)]
      : [...P4_MARKER_NAMES];

  let current = NodePath.resolve(cwd);
  for (;;) {
    for (const markerName of markerNames) {
      const candidate = NodePath.join(current, markerName);
      if (await fileExists(candidate)) {
        return candidate;
      }
    }
    const vcsConfigPath = NodePath.join(current, ".t3code", "vcs.json");
    if (await fileExists(vcsConfigPath)) {
      try {
        const raw = await NodeFSP.readFile(vcsConfigPath, "utf8");
        const parsed = JSON.parse(raw) as { vcs?: unknown; enabled?: Record<string, unknown> };
        if (parsed.vcs === "perforce" || parsed.enabled?.perforce === true) {
          return vcsConfigPath;
        }
      } catch {
        // Ignore malformed config here; VcsProjectConfig validates separately.
      }
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (env.P4CLIENT?.trim() || env.P4PORT?.trim()) {
    return "env";
  }
  return null;
}

interface ResolvedPerforceContext {
  readonly info: P4Info;
  readonly rootPath: string;
  readonly stream: string | null;
  readonly depot: string | null;
}

function resolvePerforceIgnoreFileNames(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  const names = new Set<string>([
    ...perforceVcsDefinition.ignoreFileNames,
    ".p4ignore.txt",
    "p4ignore.txt",
  ]);
  const rawEnv = env.P4IGNORE ?? env.p4ignore;
  if (rawEnv) {
    const splitter = NodePath.delimiter === ";" ? /[;,]/ : /[;,:]/;
    for (const part of rawEnv.split(splitter)) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      const base = NodePath.win32.basename(trimmed);
      if (base.length > 0) names.add(base);
    }
  }
  return [...names];
}

export const makePerforceVcsDriver = Effect.fn("PerforceVcsDriver.make")(function* () {
  const vcsHost = yield* VcsHost.VcsHost;
  const ignoreFileNames = resolvePerforceIgnoreFileNames(vcsHost.env);

  const liveFreshness = Effect.map(DateTime.now, (observedAt) => ({
    source: "live-local" as const,
    observedAt,
    expiresAt: Option.none(),
  }));

  const runP4 = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly allowNonZeroExit?: boolean;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
      readonly stdin?: string;
    },
  ) =>
    vcsHost.process.run({
      operation,
      command: "p4",
      cwd,
      args,
      allowNonZeroExit: options?.allowNonZeroExit ?? false,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    });

  const resolveContext = Effect.fn("PerforceVcsDriver.resolveContext")(function* (
    cwd: string,
    options?: { readonly requireMarker?: boolean },
  ) {
    if (options?.requireMarker !== false) {
      const marker = yield* Effect.promise(() => findPerforceMarkerOrEnv(cwd, vcsHost.env));
      if (marker === null) return null;
    }

    const infoRes = yield* runP4("PerforceVcsDriver.info", cwd, ["-ztag", "info"], {
      allowNonZeroExit: true,
      timeoutMs: 10_000,
    }).pipe(Effect.orElseSucceed(() => null));
    if (!infoRes || infoRes.exitCode !== 0) return null;

    const info = parseP4Info(infoRes.stdout);
    if (!info || !info.clientName || !info.clientRoot) return null;
    if (!isPathWithinClientRoot(cwd, info.clientRoot, info.caseInsensitive)) {
      return null;
    }

    let stream = info.clientStream;
    let depot = extractDepotFromPath(stream);
    if (!stream || !depot) {
      const specRes = yield* runP4("PerforceVcsDriver.clientSpec", cwd, ["-ztag", "client", "-o"], {
        allowNonZeroExit: true,
        timeoutMs: 10_000,
      }).pipe(Effect.orElseSucceed(() => null));
      if (specRes && specRes.exitCode === 0) {
        const spec = parseP4ClientSpec(specRes.stdout);
        if (spec) {
          stream = stream ?? spec.stream;
          depot = depot ?? extractDepotFromPath(stream) ?? extractDepotFromViews(spec.views);
        }
      }
    }

    return {
      info,
      rootPath: info.clientRoot,
      stream,
      depot,
    } satisfies ResolvedPerforceContext;
  });

  const requireContext = Effect.fn("PerforceVcsDriver.requireContext")(function* (
    operation: string,
    cwd: string,
  ) {
    const ctx = yield* resolveContext(cwd, { requireMarker: false });
    if (!ctx) {
      return yield* new VcsProcessExitError({
        operation,
        command: "p4 -ztag info",
        cwd,
        exitCode: 1,
        detail:
          "No Perforce workspace was detected for this folder. Ensure P4PORT, P4USER, and P4CLIENT are set in .p4config or the environment.",
      });
    }
    return ctx;
  });

  const detectRepository: VcsDriverInstance["detectRepository"] = Effect.fn(
    "PerforceVcsDriver.detectRepository",
  )(function* (cwd) {
    const marker = yield* Effect.promise(() => findPerforceMarkerOrEnv(cwd, vcsHost.env));
    if (marker === null) return null;
    const ctx = yield* resolveContext(cwd, { requireMarker: false });
    if (!ctx) return null;
    return {
      kind: "perforce",
      rootPath: ctx.rootPath,
      metadataPath: marker === "env" ? null : marker,
      freshness: yield* liveFreshness,
    } satisfies VcsRepositoryIdentity;
  });

  const isInsideWorkTree: VcsDriverInstance["isInsideWorkTree"] = (cwd) =>
    detectRepository(cwd).pipe(Effect.map((repo) => repo !== null));

  const resolveRepositoryIdentity: NonNullable<VcsDriverInstance["resolveRepositoryIdentity"]> =
    Effect.fn("PerforceVcsDriver.resolveRepositoryIdentity")(function* (cwd) {
      const ctx = yield* resolveContext(cwd);
      if (!ctx || !ctx.info.serverAddress) return null;
      return buildPerforceCanonicalIdentity({
        serverAddress: ctx.info.serverAddress,
        rootPath: ctx.rootPath,
        stream: ctx.stream,
        depot: ctx.depot,
        clientName: ctx.info.clientName,
      }) satisfies VcsCanonicalRepositoryIdentity;
    });

  const initRepository: VcsDriverInstance["initRepository"] = Effect.fn(
    "PerforceVcsDriver.initRepository",
  )(function* (input: VcsInitInput) {
    // Verify whether a workspace already responds; otherwise scaffold `.p4config` template
    // and inform the user which Perforce client fields to complete.
    const existing = yield* resolveContext(input.cwd, { requireMarker: false });
    if (existing) return;
    const configPath = NodePath.join(input.cwd, ".p4config");
    const hasConfig = yield* Effect.promise(() => fileExists(configPath));
    if (!hasConfig) {
      const template = [
        "# Configure Perforce Helix Core connection for this workspace:",
        `P4PORT=${vcsHost.env.P4PORT ?? "perforce:1666"}`,
        `P4USER=${vcsHost.env.P4USER ?? ""}`,
        `P4CLIENT=${vcsHost.env.P4CLIENT ?? ""}`,
        "P4IGNORE=.p4ignore",
        "",
      ].join("\n");
      yield* Effect.promise(() => NodeFSP.writeFile(configPath, template, "utf8"));
    }
    const verified = yield* resolveContext(input.cwd, { requireMarker: false });
    if (!verified) {
      return yield* new VcsProcessExitError({
        operation: "PerforceVcsDriver.initRepository",
        command: "p4 -ztag info",
        cwd: input.cwd,
        exitCode: 1,
        detail:
          "Created .p4config, but no active Perforce client workspace matches this directory yet. Set P4PORT, P4USER, and P4CLIENT in .p4config (or run `p4 client`) to bind this workspace.",
      });
    }
  });

  const listRemotes: VcsDriverInstance["listRemotes"] = Effect.fn("PerforceVcsDriver.listRemotes")(
    function* (cwd) {
      const identity = yield* resolveRepositoryIdentity(cwd);
      const freshness = yield* liveFreshness;
      if (!identity) {
        return { remotes: [], freshness } satisfies VcsListRemotesResult;
      }
      return {
        remotes: [
          {
            name: identity.remoteName,
            url: identity.remoteUrl,
            pushUrl: Option.some(identity.remoteUrl),
            isPrimary: true,
          },
        ],
        freshness,
      } satisfies VcsListRemotesResult;
    },
  );

  const filterIgnoredPaths: VcsDriverInstance["filterIgnoredPaths"] = Effect.fn(
    "PerforceVcsDriver.filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    const ctx = yield* resolveContext(cwd);
    const root = ctx?.rootPath ?? cwd;
    const rules = yield* Effect.promise(() => loadIgnoreRulesForRoot(root, ignoreFileNames));
    return relativePaths.filter((relPath) => !isPathIgnored(relPath, false, rules));
  });

  const listWorkspaceFiles: VcsDriverInstance["listWorkspaceFiles"] = Effect.fn(
    "PerforceVcsDriver.listWorkspaceFiles",
  )(function* (cwd) {
    const ctx = yield* resolveContext(cwd);
    const root = ctx?.rootPath ?? cwd;
    const walked = yield* Effect.promise((signal) =>
      walkWorkspaceFiles({
        rootDir: root,
        metadataDirNames: perforceVcsDefinition.metadataDirNames,
        ignoreFileNames,
        defaultIgnoredDirNames: DEFAULT_CHECKPOINT_IGNORED_DIR_NAMES,
        signal,
      }),
    );
    return {
      paths: walked.paths,
      truncated: walked.truncated,
      freshness: yield* liveFreshness,
    } satisfies VcsListWorkspaceFilesResult;
  });

  const execute: NonNullable<VcsDriverInstance["execute"]> = (input) =>
    vcsHost.process.run({ ...input, command: "p4" });

  const collectDiffStats = Effect.fn("PerforceVcsDriver.collectDiffStats")(function* (
    cwd: string,
    ctx: ResolvedPerforceContext,
  ) {
    const diffRes = yield* runP4("PerforceVcsDriver.diffStats", cwd, ["diff", "-du"], {
      allowNonZeroExit: true,
      maxOutputBytes: REVIEW_DIFF_MAX_BYTES,
    }).pipe(Effect.orElseSucceed(() => null));
    const statsByPath = new Map<string, { insertions: number; deletions: number }>();
    if (!diffRes || diffRes.exitCode !== 0) return statsByPath;
    for (const entry of parseP4UnifiedDiff(diffRes.stdout)) {
      const rel =
        toRelativeRepoPath(entry.localPath, ctx.rootPath, ctx.info.caseInsensitive) ??
        entry.localPath;
      statsByPath.set(rel, { insertions: entry.insertions, deletions: entry.deletions });
    }
    return statsByPath;
  });

  const statusDetailsLocal: VcsDriverInstance["statusDetailsLocal"] = Effect.fn(
    "PerforceVcsDriver.statusDetailsLocal",
  )(function* (cwd, options?: VcsLocalStatusOptions) {
    const ctx = yield* resolveContext(cwd);
    if (!ctx) {
      return {
        isRepo: false,
        hasOriginRemote: false,
        isDefaultBranch: false,
        branch: null,
        upstreamRef: null,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
      } satisfies VcsLocalStatusDetails;
    }

    const [openedRes, statusRes] = yield* Effect.all(
      [
        runP4("PerforceVcsDriver.opened", cwd, ["-ztag", "opened", "..."], {
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        }).pipe(Effect.orElseSucceed(() => null)),
        runP4("PerforceVcsDriver.status", cwd, ["-ztag", "status"], {
          allowNonZeroExit: true,
          timeoutMs: 15_000,
        }).pipe(Effect.orElseSucceed(() => null)),
      ],
      { concurrency: "unbounded" },
    );

    const fileMap = new Map<string, { insertions: number; deletions: number }>();
    const recordFile = (localOrDepotPath: string | null) => {
      if (!localOrDepotPath) return;
      const rel =
        toRelativeRepoPath(localOrDepotPath, ctx.rootPath, ctx.info.caseInsensitive) ??
        localOrDepotPath;
      if (rel.length === 0) return;
      if (!fileMap.has(rel)) {
        fileMap.set(rel, { insertions: 0, deletions: 0 });
      }
    };

    if (openedRes && openedRes.exitCode === 0) {
      for (const item of parseP4Opened(openedRes.stdout)) {
        recordFile(item.localPath ?? item.clientFile ?? item.depotFile);
      }
    }
    if (statusRes && statusRes.exitCode === 0) {
      for (const item of parseP4Status(statusRes.stdout)) {
        recordFile(item.clientFile ?? item.depotFile);
      }
    }

    if (options?.includeNumstat !== false && fileMap.size > 0) {
      const diffStats = yield* collectDiffStats(cwd, ctx);
      for (const [rel, counts] of diffStats.entries()) {
        fileMap.set(rel, counts);
      }
    }

    const files = Array.from(fileMap.entries()).map(([filePath, counts]) => ({
      path: filePath,
      insertions: counts.insertions,
      deletions: counts.deletions,
    }));
    const insertions = files.reduce((sum, f) => sum + f.insertions, 0);
    const deletions = files.reduce((sum, f) => sum + f.deletions, 0);

    const branch = ctx.stream ?? ctx.info.clientName;
    const isDefaultBranch = branch !== null && /\/(main|mainline|trunk)$/i.test(branch.trim());

    return {
      isRepo: true,
      hasOriginRemote: ctx.info.serverAddress !== null,
      isDefaultBranch,
      branch,
      upstreamRef: ctx.stream,
      hasWorkingTreeChanges: files.length > 0,
      workingTree: { files, insertions, deletions },
      hasUpstream: ctx.stream !== null,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
    } satisfies VcsLocalStatusDetails;
  });

  const statusDetailsRemote: VcsDriverInstance["statusDetailsRemote"] = Effect.fn(
    "PerforceVcsDriver.statusDetailsRemote",
  )(function* (cwd, _options?: VcsRemoteStatusOptions) {
    const ctx = yield* resolveContext(cwd);
    if (!ctx) {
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
    const syncPreview = yield* runP4(
      "PerforceVcsDriver.syncPreview",
      cwd,
      ["-ztag", "sync", "-n"],
      {
        allowNonZeroExit: true,
        timeoutMs: 15_000,
      },
    ).pipe(Effect.orElseSucceed(() => null));
    const behindCount =
      syncPreview &&
      syncPreview.exitCode === 0 &&
      !isUpToDateSyncOutput(syncPreview.stdout, syncPreview.stderr)
        ? parseP4Ztag(syncPreview.stdout).length
        : 0;
    const branch = ctx.stream ?? ctx.info.clientName;
    const isDefaultBranch = branch !== null && /\/(main|mainline|trunk)$/i.test(branch.trim());
    return {
      isRepo: true,
      hasPrimaryRemote: ctx.info.serverAddress !== null,
      defaultBranch: isDefaultBranch ? branch : null,
      isDefaultBranch,
      branch,
      upstreamRef: ctx.stream,
      hasUpstream: ctx.stream !== null,
      aheadCount: 0,
      behindCount,
      aheadOfDefaultCount: 0,
    };
  });

  const statusDetails: VcsDriverInstance["statusDetails"] = Effect.fn(
    "PerforceVcsDriver.statusDetails",
  )(function* (cwd, options) {
    const local = yield* statusDetailsLocal(cwd, options);
    if (!local.isRepo) return local;
    const remote = yield* statusDetailsRemote(cwd);
    return {
      ...local,
      behindCount: remote.behindCount,
      hasOriginRemote: remote.hasPrimaryRemote,
      hasUpstream: remote.hasUpstream,
    };
  });

  const status: VcsDriverInstance["status"] = Effect.fn("PerforceVcsDriver.status")(function* (
    input: VcsStatusInput,
  ) {
    const details = yield* statusDetails(input.cwd);
    return {
      isRepo: details.isRepo,
      vcsKind: "perforce",
      capabilities: perforceVcsDefinition.capabilities,
      hasPrimaryRemote: details.hasOriginRemote,
      isDefaultRef: details.isDefaultBranch,
      refName: details.branch,
      hasWorkingTreeChanges: details.hasWorkingTreeChanges,
      workingTree: details.workingTree,
      hasUpstream: details.hasUpstream,
      aheadCount: details.aheadCount,
      behindCount: details.behindCount,
      aheadOfDefaultCount: details.aheadOfDefaultCount,
      pr: null,
    } satisfies VcsStatusResult;
  });

  const readCurrentBranch: VcsDriverInstance["readCurrentBranch"] = Effect.fn(
    "PerforceVcsDriver.readCurrentBranch",
  )(function* (cwd) {
    const ctx = yield* resolveContext(cwd);
    return ctx ? (ctx.stream ?? ctx.info.clientName) : null;
  });

  const readNonDefaultBranch: VcsDriverInstance["readNonDefaultBranch"] = Effect.fn(
    "PerforceVcsDriver.readNonDefaultBranch",
  )(function* (cwd) {
    const branch = yield* readCurrentBranch(cwd);
    if (!branch || /\/(main|mainline|trunk)$/i.test(branch.trim())) return null;
    return branch;
  });

  const listRefs: VcsDriverInstance["listRefs"] = Effect.fn("PerforceVcsDriver.listRefs")(
    function* (input: VcsListRefsInput) {
      const ctx = yield* resolveContext(input.cwd);
      if (!ctx) {
        return {
          vcsKind: "perforce",
          isAtRepositoryRoot: false,
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        } satisfies VcsListRefsResult;
      }

      const depotFilter = ctx.depot ? `//${ctx.depot}/...` : "//...";
      const streamsRes = yield* runP4(
        "PerforceVcsDriver.listStreams",
        input.cwd,
        ["-ztag", "streams", depotFilter],
        { allowNonZeroExit: true },
      ).pipe(Effect.orElseSucceed(() => null));

      const rawStreams =
        streamsRes && streamsRes.exitCode === 0 ? parseP4Streams(streamsRes.stdout) : [];
      const query = input.query?.trim().toLowerCase() ?? "";
      const allRefs: Array<VcsRef> = rawStreams
        .filter((entry) =>
          query.length === 0
            ? true
            : entry.stream.toLowerCase().includes(query) ||
              entry.name.toLowerCase().includes(query),
        )
        .map((entry) => ({
          name: entry.stream,
          current: ctx.stream !== null && entry.stream.toLowerCase() === ctx.stream.toLowerCase(),
          isDefault: entry.type === "mainline" || entry.parent === null,
          isRemote: false,
          worktreePath: null,
          ...(entry.parent ? { remoteName: entry.parent } : {}),
        }));

      // Ensure the active stream is always represented even if `p4 streams` returned none (classic client).
      if (allRefs.length === 0 && (ctx.stream || ctx.info.clientName)) {
        const name = ctx.stream ?? ctx.info.clientName!;
        allRefs.push({
          name,
          current: true,
          isDefault: true,
          isRemote: false,
          worktreePath: null,
        });
      }

      allRefs.sort((a, b) => {
        if (a.current !== b.current) return a.current ? -1 : 1;
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      const offset = input.cursor ?? 0;
      const limit = input.limit ?? DEFAULT_LIST_REFS_LIMIT;
      const page = allRefs.slice(offset, offset + limit);
      const nextCursor = offset + page.length < allRefs.length ? offset + page.length : null;
      const normalizedCwd = NodePath.resolve(input.cwd);
      const normalizedRoot = NodePath.resolve(ctx.rootPath);

      return {
        vcsKind: "perforce",
        isAtRepositoryRoot: isPathWithinClientRoot(
          normalizedRoot,
          normalizedCwd,
          ctx.info.caseInsensitive,
        ),
        refs: page,
        isRepo: true,
        hasPrimaryRemote: ctx.info.serverAddress !== null,
        nextCursor,
        totalCount: allRefs.length,
      } satisfies VcsListRefsResult;
    },
  );

  const listLocalBranchNames: VcsDriverInstance["listLocalBranchNames"] = Effect.fn(
    "PerforceVcsDriver.listLocalBranchNames",
  )(function* (cwd) {
    const listed = yield* listRefs({ cwd, limit: 200 });
    return listed.refs.map((ref) => ref.name);
  });

  const createRef: VcsDriverInstance["createRef"] = Effect.fn("PerforceVcsDriver.createRef")(
    function* (input: VcsCreateRefInput & { readonly startPoint?: string }) {
      const ctx = yield* requireContext("PerforceVcsDriver.createRef", input.cwd);
      const streamPath = resolvePerforceStreamPath(input.refName, ctx.stream, ctx.depot);
      const switchCreate = yield* runP4(
        "PerforceVcsDriver.switchCreateStream",
        input.cwd,
        ["switch", "-c", streamPath],
        { allowNonZeroExit: true },
      );
      if (switchCreate.exitCode !== 0) {
        // Fallback for Helix servers or setups where `p4 switch -c` is restricted: create stream spec then switch.
        const parentStream = input.startPoint ?? ctx.stream;
        const specArgs = parentStream
          ? ["stream", "-t", "development", "-P", parentStream, "-o", streamPath]
          : ["stream", "-t", "development", "-o", streamPath];
        const specOut = yield* runP4("PerforceVcsDriver.streamSpec", input.cwd, specArgs);
        yield* runP4("PerforceVcsDriver.createStream", input.cwd, ["stream", "-i"], {
          stdin: specOut.stdout,
        });
        yield* runP4("PerforceVcsDriver.switchStream", input.cwd, ["switch", streamPath]);
      }
      return { refName: streamPath } satisfies VcsCreateRefResult;
    },
  );

  const switchRef: VcsDriverInstance["switchRef"] = Effect.fn("PerforceVcsDriver.switchRef")(
    function* (input: VcsSwitchRefInput) {
      const ctx = yield* requireContext("PerforceVcsDriver.switchRef", input.cwd);
      const streamPath = resolvePerforceStreamPath(input.refName, ctx.stream, ctx.depot);
      yield* runP4("PerforceVcsDriver.switchStream", input.cwd, ["switch", streamPath]);
      return { refName: streamPath } satisfies VcsSwitchRefResult;
    },
  );

  const createPendingChangelist = Effect.fn("PerforceVcsDriver.createPendingChangelist")(function* (
    cwd: string,
    ctx: ResolvedPerforceContext,
    description: string,
  ) {
    const spec = formatPendingChangelistSpec({
      description,
      client: ctx.info.clientName,
      user: ctx.info.userName,
    });
    const res = yield* runP4("PerforceVcsDriver.createChangelist", cwd, ["change", "-i"], {
      stdin: spec,
    });
    const cl = parseChangelistNumber(res.stdout);
    if (!cl) {
      return yield* new VcsProcessExitError({
        operation: "PerforceVcsDriver.createChangelist",
        command: "p4 change -i",
        cwd,
        exitCode: 1,
        detail: `Could not parse changelist number from Perforce output: ${res.stdout.trim()}`,
      });
    }
    return cl;
  });

  const prepareCommitContext: NonNullable<VcsDriverInstance["prepareCommitContext"]> = Effect.fn(
    "PerforceVcsDriver.prepareCommitContext",
  )(function* (cwd, filePaths, options) {
    const details = yield* statusDetailsLocal(cwd, { includeNumstat: true });
    if (!details.isRepo) return null;
    const selectedFiles =
      filePaths && filePaths.length > 0
        ? details.workingTree.files.filter((file) => filePaths.includes(file.path))
        : details.workingTree.files;
    if (selectedFiles.length === 0) return null;

    const summary = selectedFiles
      .map((file) => `${file.path} (+${file.insertions} -${file.deletions})`)
      .join("\n");
    let patch = "";
    if (options?.includePatch !== false) {
      const diffArgs =
        filePaths && filePaths.length > 0 ? ["diff", "-du", ...filePaths] : ["diff", "-du"];
      const diffRes = yield* runP4("PerforceVcsDriver.prepareCommitContext.diff", cwd, diffArgs, {
        allowNonZeroExit: true,
        maxOutputBytes: 256_000,
      }).pipe(Effect.orElseSucceed(() => null));
      patch = diffRes?.exitCode === 0 ? diffRes.stdout : "";
    }
    return {
      stagedSummary: summary,
      stagedPatch: patch,
    } satisfies VcsPreparedCommitContext;
  });

  const commit: NonNullable<VcsDriverInstance["commit"]> = Effect.fn("PerforceVcsDriver.commit")(
    function* (cwd, subject, body, options?: VcsCommitOptions) {
      const ctx = yield* requireContext("PerforceVcsDriver.commit", cwd);
      const description =
        body.trim().length > 0 ? `${subject.trim()}\n\n${body.trim()}` : subject.trim();
      const stagePaths = options?.stage?.filePaths;
      const targetArgs = stagePaths && stagePaths.length > 0 ? [...stagePaths] : ["..."];

      // Reconcile local workspace changes so new/edited/deleted files are opened in Perforce.
      const cl = yield* createPendingChangelist(cwd, ctx, description);
      const reconcileRes = yield* runP4(
        "PerforceVcsDriver.reconcile",
        cwd,
        ["reconcile", "-c", cl, ...targetArgs],
        { allowNonZeroExit: true },
      );
      if (
        reconcileRes.exitCode !== 0 &&
        !isNoFilesOutput(reconcileRes.stdout, reconcileRes.stderr)
      ) {
        return yield* new VcsProcessExitError({
          operation: "PerforceVcsDriver.reconcile",
          command: `p4 reconcile -c ${cl}`,
          cwd,
          exitCode: reconcileRes.exitCode,
          detail: reconcileRes.stderr.trim() || reconcileRes.stdout.trim() || "p4 reconcile failed",
        });
      }

      // Also move already-opened default-changelist files matching targets into our submit changelist.
      yield* runP4("PerforceVcsDriver.reopen", cwd, ["reopen", "-c", cl, ...targetArgs], {
        allowNonZeroExit: true,
      });

      const openedCheck = yield* runP4(
        "PerforceVcsDriver.openedForSubmit",
        cwd,
        ["-ztag", "opened", "-c", cl],
        {
          allowNonZeroExit: true,
        },
      );
      const opened = openedCheck.exitCode === 0 ? parseP4Opened(openedCheck.stdout) : [];
      if (opened.length === 0) {
        // Delete empty changelist before reporting nothing to commit.
        yield* runP4("PerforceVcsDriver.deleteEmptyCl", cwd, ["change", "-d", cl], {
          allowNonZeroExit: true,
        }).pipe(Effect.ignore);
        return yield* new VcsNothingToCommitError({
          operation: "PerforceVcsDriver.commit",
          cwd,
          detail: "No modified or opened files to submit in Perforce.",
        });
      }

      const submitRes = yield* runP4("PerforceVcsDriver.submit", cwd, ["submit", "-c", cl]);
      const submittedCl = parseChangelistNumber(submitRes.stdout) ?? cl;
      return { commitSha: submittedCl } satisfies VcsCommitResult;
    },
  );

  const pullCurrentBranch: NonNullable<VcsDriverInstance["pullCurrentBranch"]> = Effect.fn(
    "PerforceVcsDriver.pullCurrentBranch",
  )(function* (cwd) {
    const ctx = yield* requireContext("PerforceVcsDriver.pullCurrentBranch", cwd);
    const branch = ctx.stream ?? ctx.info.clientName ?? "workspace";
    const syncRes = yield* runP4("PerforceVcsDriver.sync", cwd, ["-ztag", "sync"], {
      allowNonZeroExit: true,
      timeoutMs: 120_000,
    });
    if (syncRes.exitCode !== 0 && !isUpToDateSyncOutput(syncRes.stdout, syncRes.stderr)) {
      return yield* new VcsProcessExitError({
        operation: "PerforceVcsDriver.sync",
        command: "p4 -ztag sync",
        cwd,
        exitCode: syncRes.exitCode,
        detail: syncRes.stderr.trim() || syncRes.stdout.trim() || "p4 sync failed",
      });
    }
    const updatedRecords = parseP4Ztag(syncRes.stdout);
    const upToDate =
      updatedRecords.length === 0 || isUpToDateSyncOutput(syncRes.stdout, syncRes.stderr);
    return {
      status: upToDate ? "skipped_up_to_date" : "pulled",
      refName: branch,
      upstreamRef: ctx.stream,
    } satisfies VcsPullResult;
  });

  const shelveWorkspaceChanges = Effect.fn("PerforceVcsDriver.shelveWorkspaceChanges")(function* (
    cwd: string,
    description: string,
  ) {
    const ctx = yield* requireContext("PerforceVcsDriver.shelve", cwd);
    const details = yield* statusDetailsLocal(cwd, { includeNumstat: false });
    if (!details.hasWorkingTreeChanges) {
      return null;
    }
    const cl = yield* createPendingChangelist(cwd, ctx, description);
    yield* runP4("PerforceVcsDriver.shelve.reconcile", cwd, ["reconcile", "-c", cl, "..."], {
      allowNonZeroExit: true,
    });
    yield* runP4("PerforceVcsDriver.shelve.reopen", cwd, ["reopen", "-c", cl, "..."], {
      allowNonZeroExit: true,
    });
    const openedRes = yield* runP4(
      "PerforceVcsDriver.shelve.opened",
      cwd,
      ["-ztag", "opened", "-c", cl],
      {
        allowNonZeroExit: true,
      },
    );
    const opened = openedRes.exitCode === 0 ? parseP4Opened(openedRes.stdout) : [];
    if (opened.length === 0) {
      yield* runP4("PerforceVcsDriver.shelve.deleteEmpty", cwd, ["change", "-d", cl], {
        allowNonZeroExit: true,
      }).pipe(Effect.ignore);
      return null;
    }
    yield* runP4("PerforceVcsDriver.shelve.run", cwd, ["shelve", "-f", "-c", cl]);
    return {
      changelist: cl,
      stream: ctx.stream,
      fileCount: opened.length,
    };
  });

  const pushCurrentBranch: NonNullable<VcsDriverInstance["pushCurrentBranch"]> = Effect.fn(
    "PerforceVcsDriver.pushCurrentBranch",
  )(function* (cwd, fallbackBranch) {
    const ctx = yield* requireContext("PerforceVcsDriver.pushCurrentBranch", cwd);
    const branch = ctx.stream ?? ctx.info.clientName ?? fallbackBranch ?? "workspace";
    const shelved = yield* shelveWorkspaceChanges(
      cwd,
      `XellCode shelf from ${ctx.info.clientName ?? "workspace"} (${branch})`,
    );
    if (!shelved) {
      return {
        status: "skipped_up_to_date",
        branch,
        upstreamBranch: ctx.stream ?? undefined,
      } satisfies VcsPushResult;
    }
    return {
      status: "pushed",
      branch,
      upstreamBranch: `shelf:${shelved.changelist}`,
    } satisfies VcsPushResult;
  });

  const readRangeContext: NonNullable<VcsDriverInstance["readRangeContext"]> = Effect.fn(
    "PerforceVcsDriver.readRangeContext",
  )(function* (cwd) {
    const details = yield* statusDetailsLocal(cwd, { includeNumstat: true });
    const diffRes = yield* runP4("PerforceVcsDriver.readRangeContext.diff", cwd, ["diff", "-du"], {
      allowNonZeroExit: true,
      maxOutputBytes: 256_000,
    }).pipe(Effect.orElseSucceed(() => null));
    const diffSummary = details.workingTree.files
      .map((f) => `${f.path} (+${f.insertions} -${f.deletions})`)
      .join("\n");
    return {
      commitSummary: details.branch ? `Perforce stream ${details.branch}` : "Perforce workspace",
      diffSummary,
      diffPatch: diffRes?.exitCode === 0 ? diffRes.stdout : "",
    } satisfies VcsRangeContext;
  });

  const getReviewBranchCommits: NonNullable<VcsDriverInstance["getReviewBranchCommits"]> =
    Effect.fn("PerforceVcsDriver.getReviewBranchCommits")(function* (
      input: ReviewBranchCommitsInput,
    ) {
      const ctx = yield* resolveContext(input.cwd);
      if (!ctx) return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
      const limit = 100;
      const targetSpec = ctx.stream ? `${ctx.stream}/...` : "...";
      const res = yield* runP4(
        "PerforceVcsDriver.getReviewBranchCommits",
        input.cwd,
        ["-ztag", "changes", "-l", "-s", "submitted", "-m", String(limit + 1), targetSpec],
        { allowNonZeroExit: true },
      );
      if (res.exitCode !== 0) {
        return { commits: [], truncated: false } satisfies ReviewBranchCommitsResult;
      }
      const entries = parseP4Changes(res.stdout);
      const truncated = entries.length > limit;
      return {
        commits: entries.slice(0, limit).map((entry) => ({
          sha: entry.change,
          subject: entry.desc.split(/\r?\n/)[0] || `CL ${entry.change}`,
          committedAt:
            entry.timeEpochSec > 0
              ? DateTime.formatIso(DateTime.makeUnsafe(entry.timeEpochSec * 1000))
              : "1970-01-01T00:00:00.000Z",
        })),
        truncated,
      } satisfies ReviewBranchCommitsResult;
    });

  const hashFilesFallback = (files: ReadonlyArray<ReviewDiffFileStat>) =>
    files
      .map((file) => `${file.path}:${file.changeType}:${file.additions}:${file.deletions}`)
      .join("\n");

  const getReviewDiffPreview: NonNullable<VcsDriverInstance["getReviewDiffPreview"]> = Effect.fn(
    "PerforceVcsDriver.getReviewDiffPreview",
  )(function* (input: ReviewDiffPreviewInput) {
    const generatedAt = yield* DateTime.now;
    const ctx = yield* resolveContext(input.cwd);
    if (!ctx) {
      return { cwd: input.cwd, generatedAt, sources: [] } satisfies ReviewDiffPreviewResult;
    }

    const sources: ReviewDiffPreviewSource[] = [];
    const currentStream = ctx.stream ?? ctx.info.clientName;

    if (input.commitSha) {
      const res = yield* runP4(
        "PerforceVcsDriver.getReviewDiffPreview.commit",
        input.cwd,
        ["describe", "-du", input.commitSha],
        { allowNonZeroExit: true, maxOutputBytes: REVIEW_DIFF_MAX_BYTES },
      );
      const diffs = res.exitCode === 0 ? parseP4UnifiedDiff(res.stdout) : [];
      const files: ReviewDiffFileStat[] = diffs.map((entry) => ({
        path:
          toRelativeRepoPath(entry.localPath, ctx.rootPath, ctx.info.caseInsensitive) ??
          entry.depotFile ??
          entry.localPath,
        previousPath: null,
        changeType: "change",
        additions: entry.insertions,
        deletions: entry.deletions,
      }));
      const diff = input.metadataOnly ? "" : res.stdout;
      sources.push({
        id: `commit:${input.commitSha}`,
        kind: "commit",
        title: `CL ${input.commitSha}`,
        baseRef: null,
        headRef: input.commitSha,
        diff,
        diffHash: sha256Hex(diff || hashFilesFallback(files)),
        truncated: res.stdoutTruncated,
        ...(input.metadataOnly ? { patchesDeferred: true } : {}),
        files,
      });
    } else if (input.sourceKind === undefined || input.sourceKind === "working-tree") {
      const diffArgs = input.file ? ["diff", "-du", input.file.path] : ["diff", "-du"];
      const [diffRes, openedRes] = yield* Effect.all(
        [
          runP4("PerforceVcsDriver.getReviewDiffPreview.workingTree", input.cwd, diffArgs, {
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_DIFF_MAX_BYTES,
          }).pipe(Effect.orElseSucceed(() => null)),
          runP4(
            "PerforceVcsDriver.getReviewDiffPreview.opened",
            input.cwd,
            ["-ztag", "opened", "..."],
            {
              allowNonZeroExit: true,
            },
          ).pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: "unbounded" },
      );

      const actionByPath = new Map<string, string>();
      if (openedRes && openedRes.exitCode === 0) {
        for (const item of parseP4Opened(openedRes.stdout)) {
          const rel =
            toRelativeRepoPath(
              item.localPath ?? item.clientFile ?? item.depotFile,
              ctx.rootPath,
              ctx.info.caseInsensitive,
            ) ?? item.depotFile;
          actionByPath.set(rel, item.action);
        }
      }

      const diffs = diffRes && diffRes.exitCode === 0 ? parseP4UnifiedDiff(diffRes.stdout) : [];
      const files: ReviewDiffFileStat[] = diffs.map((entry) => {
        const rel =
          toRelativeRepoPath(entry.localPath, ctx.rootPath, ctx.info.caseInsensitive) ??
          entry.localPath;
        return {
          path: rel,
          previousPath: null,
          changeType: classifyPerforceAction(actionByPath.get(rel) ?? null),
          additions: entry.insertions,
          deletions: entry.deletions,
        };
      });

      if (files.length > 0 || input.sourceKind === "working-tree") {
        const diff = input.metadataOnly ? "" : (diffRes?.stdout ?? "");
        sources.push({
          id: "working-tree",
          kind: "working-tree",
          title: "Working Tree",
          baseRef: currentStream,
          headRef: null,
          diff,
          diffHash: sha256Hex(diff || hashFilesFallback(files)),
          truncated: diffRes?.stdoutTruncated ?? false,
          ...(input.metadataOnly ? { patchesDeferred: true } : {}),
          files,
        });
      }
    }

    return {
      cwd: input.cwd,
      generatedAt,
      sources,
    } satisfies ReviewDiffPreviewResult;
  });

  const getReviewDiffFileContents: NonNullable<VcsDriverInstance["getReviewDiffFileContents"]> =
    Effect.fn("PerforceVcsDriver.getReviewDiffFileContents")(function* (
      input: ReviewDiffFileContentsInput,
    ) {
      const oldContents =
        input.changeType === "new"
          ? ""
          : yield* runP4(
              "PerforceVcsDriver.getReviewDiffFileContents.old",
              input.cwd,
              ["print", "-q", `${input.oldPath ?? input.newPath}#have`],
              { allowNonZeroExit: true, maxOutputBytes: REVIEW_DIFF_MAX_BYTES },
            ).pipe(
              Effect.map((res) => (res.exitCode === 0 ? res.stdout : "")),
              Effect.orElseSucceed(() => ""),
            );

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
        oldContents,
        newContents,
      } satisfies ReviewDiffFileContentsResult;
    });

  const locks: VcsFileLockOps = {
    acquire: Effect.fn("PerforceVcsDriver.locks.acquire")(function* (input) {
      yield* requireContext("PerforceVcsDriver.locks.acquire", input.cwd);
      if (input.paths.length === 0) {
        return { acquired: [], alreadyOwned: [] };
      }
      yield* runP4("PerforceVcsDriver.locks.acquire", input.cwd, ["lock", ...input.paths]);
      return {
        acquired: [...input.paths],
        alreadyOwned: [],
      };
    }),
    release: Effect.fn("PerforceVcsDriver.locks.release")(function* (input) {
      yield* requireContext("PerforceVcsDriver.locks.release", input.cwd);
      if (input.paths.length === 0) {
        return { released: [] };
      }
      yield* runP4("PerforceVcsDriver.locks.release", input.cwd, ["unlock", ...input.paths]);
      return {
        released: [...input.paths],
      };
    }),
    status: Effect.fn("PerforceVcsDriver.locks.status")(function* (input) {
      const ctx = yield* requireContext("PerforceVcsDriver.locks.status", input.cwd);
      const targetArgs = input.paths && input.paths.length > 0 ? [...input.paths] : ["..."];
      const res = yield* runP4(
        "PerforceVcsDriver.locks.status",
        input.cwd,
        ["-ztag", "opened", "-a", ...targetArgs],
        { allowNonZeroExit: true },
      );
      if (res.exitCode !== 0) return [];
      const result: Array<VcsFileLockInfo> = [];
      for (const item of parseP4Opened(res.stdout)) {
        if (!item.ourLock && !item.otherLock) continue;
        const owner = item.ourLock ? ctx.info.userName : (item.otherLockOwner ?? item.user);
        result.push({
          path: item.depotFile,
          owner,
          ...(ctx.stream ? { branch: ctx.stream } : {}),
          ownedByCurrentUser: item.ourLock,
        });
      }
      return result;
    }),
    query: Effect.fn("PerforceVcsDriver.locks.query")(function* (input) {
      const ctx = yield* requireContext("PerforceVcsDriver.locks.query", input.cwd);
      const args = ["-ztag", "opened", "-a"];
      if (input.owner) args.push("-u", input.owner);
      args.push(input.path ?? "...");
      const res = yield* runP4("PerforceVcsDriver.locks.query", input.cwd, args, {
        allowNonZeroExit: true,
      });
      if (res.exitCode !== 0) return [];
      const result: Array<VcsFileLockInfo> = [];
      for (const item of parseP4Opened(res.stdout)) {
        if (!item.ourLock && !item.otherLock) continue;
        const owner = item.ourLock ? ctx.info.userName : (item.otherLockOwner ?? item.user);
        result.push({
          path: item.depotFile,
          owner,
          ...(ctx.stream ? { branch: ctx.stream } : {}),
          ownedByCurrentUser: item.ourLock,
        });
      }
      return result;
    }),
  };

  const handoff: VcsHandoffOps = {
    packHandoff: Effect.fn("PerforceVcsDriver.handoff.pack")(function* (input) {
      const shelved = yield* shelveWorkspaceChanges(
        input.cwd,
        input.description ?? `XellCode handoff ${input.handoffId}`,
      );
      if (!shelved) return null;
      return {
        vcsKind: "perforce",
        ref: shelved.changelist,
        branch: shelved.stream,
        fileCount: shelved.fileCount,
        summary: `Shelved ${shelved.fileCount} file(s) in Perforce changelist ${shelved.changelist}${shelved.stream ? ` on ${shelved.stream}` : ""}.`,
      };
    }),
    applyHandoff: Effect.fn("PerforceVcsDriver.handoff.apply")(function* (input) {
      const ctx = yield* requireContext("PerforceVcsDriver.handoff.apply", input.cwd);
      let activeStream = ctx.stream;
      const requestedStream = input.handoff.branch?.trim() || null;
      if (
        requestedStream &&
        requestedStream.startsWith("//") &&
        (!activeStream || activeStream.toLowerCase() !== requestedStream.toLowerCase())
      ) {
        yield* runP4("PerforceVcsDriver.handoff.switchStream", input.cwd, [
          "switch",
          requestedStream,
        ]);
        activeStream = requestedStream;
      }
      yield* runP4("PerforceVcsDriver.handoff.unshelve", input.cwd, [
        "unshelve",
        "-s",
        input.handoff.ref,
        "-f",
      ]);
      return {
        worktreePath: ctx.rootPath,
        branch: activeStream,
      };
    }),
  };

  const checkpoints = makeFilesystemCheckpointOps({
    stateDir: vcsHost.config.stateDir,
    metadataDirNames: perforceVcsDefinition.metadataDirNames,
    ignoreFileNames,
    readCurrentHead: (cwd) =>
      resolveContext(cwd).pipe(
        Effect.map((ctx) => ctx?.stream ?? ctx?.info.clientName ?? null),
        Effect.orElseSucceed(() => null),
      ),
  });

  const driver: VcsDriverInstance = {
    kind: "perforce",
    definition: perforceVcsDefinition,
    capabilities: perforceVcsDefinition.capabilities,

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

    listRefs,
    listLocalBranchNames,
    createRef,
    switchRef,

    prepareCommitContext,
    commit,
    pushCurrentBranch,
    pullCurrentBranch,
    readRangeContext,

    getReviewBranchCommits,
    getReviewDiffPreview,
    getReviewDiffFileContents,

    resolveRepositoryIdentity,
    checkpoints,
    locks,
    handoff,
  };

  return driver;
});
