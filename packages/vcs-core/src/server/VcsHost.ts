import type { ServerSettings } from "@t3tools/contracts/settings";
import type { VcsError, VcsProcessExitFailureKind } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Scope from "effect/Scope";

export interface VcsProcessRunInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell?: boolean;
  readonly cwd: string;
  readonly spawnCwd?: string;
  readonly stdin?: string;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  readonly onSpawn?: () => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly outputMode?: "error" | "truncate" | undefined;
  readonly appendTruncationMarker?: boolean;
  readonly classifyFailure?: (stderr: string) => VcsProcessExitFailureKind | null;
  readonly notFoundDetail?: string;
  readonly concurrency?: { readonly key: string; readonly limit: number };
  readonly lane?: "vcs" | "external";
}

export interface VcsProcessRunOutput {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

/** Set by background discovery/polling so VCS commands run in a smaller lane than interactive ones. */
export const VcsBackgroundWork = Context.Reference<boolean>("t3/vcs/VcsBackgroundWork", {
  defaultValue: () => false,
});

/** Set during speculative checkpoint preparation so slow probes run serially and stay isolated. */
export const VcsCheckpointPreparation = Context.Reference<boolean>(
  "t3/vcs/VcsCheckpointPreparation",
  {
    defaultValue: () => false,
  },
);

/**
 * Set by one-time status readers (such as startup auto-pull) that have no follow-up poll
 * and prefer waiting for an in-flight remote fetch rather than returning cached refs.
 */
export const VcsAwaitStatusFetch = Context.Reference<boolean>("t3/vcs/VcsAwaitStatusFetch", {
  defaultValue: () => false,
});

/**
 * Controls whether repository hooks run for the calling VCS operation.
 * Only plugins with `capabilities.supportsHooks` need to consult this.
 */
export type VcsRepositoryHooksPolicy =
  | { readonly _tag: "all" }
  | { readonly _tag: "none" }
  | { readonly _tag: "approved-push"; readonly digest: string | null };

export const VcsRepositoryHooks = Context.Reference<VcsRepositoryHooksPolicy>(
  "t3/vcs/VcsRepositoryHooks",
  {
    defaultValue: () => ({ _tag: "all" }),
  },
);

export const VcsAutomaticFetchInterval = Context.Reference<Effect.Effect<Duration.Duration>>(
  "t3/vcs/VcsAutomaticFetchInterval",
  {
    defaultValue: () => Effect.succeed(Duration.seconds(60)),
  },
);

export interface VcsHostConfig {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly secretsDir: string;
  readonly worktreesDir: string;
  readonly worktreeCheckoutCacheDir: string;
}

/**
 * Host services supplied to every VCS plugin (built-in or external).
 * Plugins depend on VcsHost rather than importing anything from apps/server.
 */
export class VcsHost extends Context.Service<
  VcsHost,
  {
    readonly process: {
      readonly run: (input: VcsProcessRunInput) => Effect.Effect<VcsProcessRunOutput, VcsError>;
    };
    readonly config: VcsHostConfig;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings>;
    };
    readonly isServerInternalPath: (filePath: string) => Effect.Effect<boolean>;
    readonly resolveWorktreesDirectory: (setting: string) => string | null;
    readonly recordCommandMetric: <A, E, R>(
      operation: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly runRemovalWorker?: (
      args: ReadonlyArray<string>,
      stdin?: string,
    ) => Effect.Effect<string | undefined>;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly platform: NodeJS.Platform;
    readonly homeDirectory: string;
    readonly env: NodeJS.ProcessEnv;
  }
>()("@t3tools/vcs-core/server/VcsHost") {}

/** Services the host provides to every VCS plugin's `make` effect. */
export type VcsPluginServices =
  | VcsHost
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Scope.Scope;
