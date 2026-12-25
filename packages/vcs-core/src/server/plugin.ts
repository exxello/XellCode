import type {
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
import {
  VcsDriverKind,
  VcsProcessExitError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type VcsError,
  type VcsListRemotesResult,
  type VcsListWorkspaceFilesResult,
  type VcsRepositoryIdentity,
} from "@t3tools/contracts/vcs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { VcsPluginDefinition } from "../shared/definition.ts";
import { makeFilesystemCheckpointOps } from "./FilesystemCheckpointOps.ts";
import { isPathIgnored, loadIgnoreRulesForRoot, walkWorkspaceFiles } from "./ignoreMatcher.ts";
import type {
  VcsCommitOptions,
  VcsCommitResult,
  VcsCreateWorktreeOptions,
  VcsDriverInstance,
  VcsLocalStatusDetails,
  VcsLocalStatusOptions,
  VcsPreparedCommitContext,
  VcsPushResult,
  VcsRemoteStatusDetails,
  VcsRemoteStatusOptions,
} from "./VcsDriver.ts";
import {
  VcsHost,
  type VcsPluginServices,
  type VcsProcessRunInput,
  type VcsProcessRunOutput,
} from "./VcsHost.ts";

export const VCS_PLUGIN_API_VERSION = 1 as const;

export interface VcsPlugin {
  readonly apiVersion: typeof VCS_PLUGIN_API_VERSION;
  readonly kind: VcsDriverKind;
  readonly definition: VcsPluginDefinition;
  readonly make: Effect.Effect<VcsDriverInstance, never, VcsPluginServices>;
}

export const defineVcsPlugin = (plugin: VcsPlugin): VcsPlugin => plugin;

const decodeVcsDriverKind = Schema.decodeUnknownOption(VcsDriverKind);

/**
 * Validates a dynamically imported external VCS plugin module (default or `plugin` export).
 * Returns null if the module does not conform to the `VcsPlugin` v1 contract.
 */
export function validateVcsPlugin(candidate: unknown): VcsPlugin | null {
  if (typeof candidate !== "object" || candidate === null) return null;
  const record = candidate as Record<string, unknown>;
  const target =
    record.apiVersion === VCS_PLUGIN_API_VERSION
      ? record
      : typeof record.plugin === "object" && record.plugin !== null
        ? (record.plugin as Record<string, unknown>)
        : typeof record.default === "object" && record.default !== null
          ? (record.default as Record<string, unknown>)
          : null;
  if (!target) return null;
  if (target.apiVersion !== VCS_PLUGIN_API_VERSION) return null;
  if (typeof target.kind !== "string" || Option.isNone(decodeVcsDriverKind(target.kind))) {
    return null;
  }
  if (typeof target.definition !== "object" || target.definition === null) return null;
  const def = target.definition as Record<string, unknown>;
  if (
    def.kind !== target.kind ||
    typeof def.label !== "string" ||
    typeof def.description !== "string" ||
    typeof def.defaultEnabled !== "boolean" ||
    typeof def.installHint !== "string" ||
    !Array.isArray(def.metadataDirNames) ||
    !Array.isArray(def.ignoreFileNames) ||
    typeof def.capabilities !== "object" ||
    def.capabilities === null
  ) {
    return null;
  }
  if (typeof target.make === "object" && target.make !== null) {
    return target as unknown as VcsPlugin;
  }
  const hooks = target.hooks as Record<string, unknown> | undefined;
  if (
    typeof hooks === "object" &&
    hooks !== null &&
    typeof hooks.detectRepository === "function" &&
    typeof hooks.statusDetailsLocal === "function"
  ) {
    return defineSimpleVcsPlugin({
      definition: def as unknown as VcsPluginDefinition,
      hooks: hooks as unknown as SimpleVcsPluginHooks,
    });
  }
  return null;
}

export interface SimpleVcsPluginContext {
  readonly runProcess: (input: VcsProcessRunInput) => Promise<VcsProcessRunOutput>;
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
}

export interface SimpleVcsPluginHooks {
  readonly detectRepository: (
    cwd: string,
    ctx: SimpleVcsPluginContext,
  ) => Promise<{ readonly rootPath: string; readonly metadataPath: string | null } | null>;
  readonly initRepository?: (input: VcsInitInput, ctx: SimpleVcsPluginContext) => Promise<void>;
  readonly listWorkspaceFiles?: (
    cwd: string,
    ctx: SimpleVcsPluginContext,
  ) => Promise<{ readonly paths: ReadonlyArray<string>; readonly truncated: boolean }>;
  readonly listRemotes?: (
    cwd: string,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsListRemotesResult["remotes"]>;
  readonly statusDetailsLocal: (
    cwd: string,
    options: VcsLocalStatusOptions | undefined,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsLocalStatusDetails>;
  readonly statusDetailsRemote?: (
    cwd: string,
    options: VcsRemoteStatusOptions | undefined,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsRemoteStatusDetails>;
  readonly listRefs?: (
    input: VcsListRefsInput,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsListRefsResult>;
  readonly createRef?: (
    input: VcsCreateRefInput & { readonly startPoint?: string },
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsCreateRefResult>;
  readonly switchRef?: (
    input: VcsSwitchRefInput,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsSwitchRefResult>;
  readonly prepareCommitContext?: (
    cwd: string,
    filePaths: readonly string[] | undefined,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsPreparedCommitContext | null>;
  readonly commit?: (
    cwd: string,
    subject: string,
    body: string,
    options: VcsCommitOptions | undefined,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsCommitResult>;
  readonly pushCurrentBranch?: (
    cwd: string,
    fallbackBranch: string | null,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsPushResult>;
  readonly pullCurrentBranch?: (cwd: string, ctx: SimpleVcsPluginContext) => Promise<VcsPullResult>;
  readonly createWorktree?: (
    input: VcsCreateWorktreeInput,
    options: VcsCreateWorktreeOptions | undefined,
    ctx: SimpleVcsPluginContext,
  ) => Promise<VcsCreateWorktreeResult>;
  readonly removeWorktree?: (
    input: VcsRemoveWorktreeInput,
    ctx: SimpleVcsPluginContext,
  ) => Promise<void>;
  readonly listWorktreePaths?: (cwd: string, ctx: SimpleVcsPluginContext) => Promise<string[]>;
}

/**
 * Promise-based helper for authoring external JS/ESM VCS plugins without writing Effect directly.
 */
export function defineSimpleVcsPlugin(input: {
  readonly definition: VcsPluginDefinition;
  readonly hooks: SimpleVcsPluginHooks;
}): VcsPlugin {
  const { definition, hooks } = input;
  const kind = definition.kind;

  const wrapPromise = <A>(operation: string, cwd: string, fn: () => Promise<A>) =>
    Effect.tryPromise({
      try: fn,
      catch: (cause): VcsError =>
        new VcsProcessExitError({
          operation,
          command: definition.executable ?? kind,
          cwd,
          exitCode: 1,
          detail: cause instanceof Error ? cause.message : String(cause),
          failureKind: "command-failed",
        }),
    });

  const unsupported = (operation: string) =>
    Effect.fail(
      new VcsUnsupportedOperationError({
        operation,
        kind,
        detail: `${definition.label} does not implement ${operation}.`,
      }),
    );

  return defineVcsPlugin({
    apiVersion: VCS_PLUGIN_API_VERSION,
    kind,
    definition,
    make: Effect.gen(function* () {
      const host = yield* VcsHost;
      const services = yield* Effect.context<never>();
      const runHostProcess = Effect.runPromiseWith(services);
      const ctx: SimpleVcsPluginContext = {
        runProcess: (runInput) => runHostProcess(host.process.run(runInput)),
        stateDir: host.config.stateDir,
        worktreesDir: host.config.worktreesDir,
        platform: host.platform,
        env: host.env,
      };

      const nowFreshness = Effect.map(DateTime.now, (observedAt) => ({
        source: "live-local" as const,
        observedAt,
        expiresAt: Option.none<DateTime.Utc>(),
      }));

      const detectRepository = Effect.fn(`${kind}.detectRepository`)(function* (cwd: string) {
        const detected = yield* Effect.tryPromise({
          try: () => hooks.detectRepository(cwd, ctx),
          catch: (cause) =>
            new VcsRepositoryDetectionError({
              operation: `${kind}.detectRepository`,
              cwd,
              detail: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        });
        if (!detected) return null;
        return {
          kind,
          rootPath: detected.rootPath,
          metadataPath: detected.metadataPath,
          freshness: yield* nowFreshness,
        } satisfies VcsRepositoryIdentity;
      });

      const statusDetailsLocal = (cwd: string, options?: VcsLocalStatusOptions) =>
        wrapPromise(`${kind}.statusDetailsLocal`, cwd, () =>
          hooks.statusDetailsLocal(cwd, options, ctx),
        );

      const statusDetailsRemote = (cwd: string, options?: VcsRemoteStatusOptions) =>
        hooks.statusDetailsRemote
          ? wrapPromise(`${kind}.statusDetailsRemote`, cwd, () =>
              hooks.statusDetailsRemote!(cwd, options, ctx),
            )
          : statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
              Effect.map((local): VcsRemoteStatusDetails => ({
                isRepo: local.isRepo,
                hasPrimaryRemote: local.hasOriginRemote,
                defaultBranch: local.isDefaultBranch ? local.branch : null,
                isDefaultBranch: local.isDefaultBranch,
                branch: local.branch,
                upstreamRef: local.upstreamRef,
                hasUpstream: local.hasUpstream,
                aheadCount: local.aheadCount,
                behindCount: local.behindCount,
                aheadOfDefaultCount: local.aheadOfDefaultCount,
              })),
            );

      const checkpoints = definition.capabilities.supportsCheckpoints
        ? makeFilesystemCheckpointOps({
            stateDir: host.config.stateDir,
            metadataDirNames: definition.metadataDirNames,
            ignoreFileNames: definition.ignoreFileNames,
            readCurrentHead: (cwd) =>
              statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
                Effect.map((local) => local.headSha ?? null),
                Effect.orElseSucceed(() => null),
              ),
          })
        : undefined;

      const driver: VcsDriverInstance = {
        kind,
        definition,
        capabilities: definition.capabilities,
        detectRepository,
        isInsideWorkTree: (cwd) =>
          detectRepository(cwd).pipe(Effect.map((identity) => identity !== null)),
        initRepository: (initInput) =>
          hooks.initRepository
            ? wrapPromise(`${kind}.initRepository`, initInput.cwd, () =>
                hooks.initRepository!(initInput, ctx),
              )
            : unsupported(`${kind}.initRepository`),
        listWorkspaceFiles: Effect.fn(`${kind}.listWorkspaceFiles`)(function* (cwd: string) {
          const listed = hooks.listWorkspaceFiles
            ? yield* wrapPromise(`${kind}.listWorkspaceFiles`, cwd, () =>
                hooks.listWorkspaceFiles!(cwd, ctx),
              )
            : yield* wrapPromise(`${kind}.listWorkspaceFiles`, cwd, () =>
                walkWorkspaceFiles({
                  rootDir: cwd,
                  metadataDirNames: definition.metadataDirNames,
                  ignoreFileNames: definition.ignoreFileNames,
                }),
              );
          return {
            paths: listed.paths,
            truncated: listed.truncated,
            freshness: yield* nowFreshness,
          } satisfies VcsListWorkspaceFilesResult;
        }),
        listRemotes: Effect.fn(`${kind}.listRemotes`)(function* (cwd: string) {
          const remotes = hooks.listRemotes
            ? yield* wrapPromise(`${kind}.listRemotes`, cwd, () => hooks.listRemotes!(cwd, ctx))
            : [];
          return {
            remotes,
            freshness: yield* nowFreshness,
          } satisfies VcsListRemotesResult;
        }),
        filterIgnoredPaths: (cwd, relativePaths) =>
          wrapPromise(`${kind}.filterIgnoredPaths`, cwd, async () => {
            if (relativePaths.length === 0) return [];
            const rules = await loadIgnoreRulesForRoot(cwd, definition.ignoreFileNames);
            return relativePaths.filter((p) => !isPathIgnored(p, false, rules));
          }),
        status: Effect.fn(`${kind}.status`)(function* (statusInput: VcsStatusInput) {
          const local = yield* statusDetailsLocal(statusInput.cwd);
          return {
            isRepo: local.isRepo,
            vcsKind: kind,
            capabilities: definition.capabilities,
            ...(local.sourceControlProvider
              ? { sourceControlProvider: local.sourceControlProvider }
              : {}),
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
        }),
        statusDetails: (cwd, options) => statusDetailsLocal(cwd, options),
        statusDetailsLocal,
        statusDetailsRemote,
        readCurrentBranch: (cwd) =>
          statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
            Effect.map((local) => local.branch),
          ),
        readNonDefaultBranch: (cwd) =>
          statusDetailsLocal(cwd, { includeNumstat: false }).pipe(
            Effect.map((local) => (local.isDefaultBranch ? null : local.branch)),
          ),
        listRefs: (listInput) =>
          hooks.listRefs
            ? wrapPromise(`${kind}.listRefs`, listInput.cwd, () => hooks.listRefs!(listInput, ctx))
            : Effect.succeed({
                vcsKind: kind,
                refs: [],
                isRepo: true,
                hasPrimaryRemote: false,
                nextCursor: null,
                totalCount: 0,
              }),
        listLocalBranchNames: (cwd) =>
          hooks.listRefs
            ? wrapPromise(`${kind}.listLocalBranchNames`, cwd, async () => {
                const res = await hooks.listRefs!({ cwd, refKind: "local" }, ctx);
                return res.refs.map((r) => r.name);
              })
            : Effect.succeed([]),
        createRef: (createInput) =>
          hooks.createRef
            ? wrapPromise(`${kind}.createRef`, createInput.cwd, () =>
                hooks.createRef!(createInput, ctx),
              )
            : unsupported(`${kind}.createRef`),
        switchRef: (switchInput) =>
          hooks.switchRef
            ? wrapPromise(`${kind}.switchRef`, switchInput.cwd, () =>
                hooks.switchRef!(switchInput, ctx),
              )
            : unsupported(`${kind}.switchRef`),
        ...(hooks.prepareCommitContext
          ? {
              prepareCommitContext: (cwd, filePaths) =>
                wrapPromise(`${kind}.prepareCommitContext`, cwd, () =>
                  hooks.prepareCommitContext!(cwd, filePaths, ctx),
                ),
            }
          : {}),
        ...(hooks.commit
          ? {
              commit: (cwd, subject, body, opts) =>
                wrapPromise(`${kind}.commit`, cwd, () =>
                  hooks.commit!(cwd, subject, body, opts, ctx),
                ),
            }
          : {}),
        ...(hooks.pushCurrentBranch
          ? {
              pushCurrentBranch: (cwd, fallbackBranch) =>
                wrapPromise(`${kind}.pushCurrentBranch`, cwd, () =>
                  hooks.pushCurrentBranch!(cwd, fallbackBranch, ctx),
                ),
            }
          : {}),
        ...(hooks.pullCurrentBranch
          ? {
              pullCurrentBranch: (cwd) =>
                wrapPromise(`${kind}.pullCurrentBranch`, cwd, () =>
                  hooks.pullCurrentBranch!(cwd, ctx),
                ),
            }
          : {}),
        ...(hooks.createWorktree
          ? {
              createWorktree: (wtInput, opts) =>
                wrapPromise(`${kind}.createWorktree`, wtInput.cwd, () =>
                  hooks.createWorktree!(wtInput, opts, ctx),
                ),
            }
          : {}),
        ...(hooks.removeWorktree
          ? {
              removeWorktree: (wtInput) =>
                wrapPromise(`${kind}.removeWorktree`, wtInput.cwd, () =>
                  hooks.removeWorktree!(wtInput, ctx),
                ),
            }
          : {}),
        ...(hooks.listWorktreePaths
          ? {
              listWorktreePaths: (cwd) =>
                wrapPromise(`${kind}.listWorktreePaths`, cwd, () =>
                  hooks.listWorktreePaths!(cwd, ctx),
                ),
            }
          : {}),
        ...(checkpoints ? { checkpoints } : {}),
      };

      return driver;
    }),
  });
}
