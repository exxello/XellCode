import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Semaphore from "effect/Semaphore";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type VcsError,
  type VcsProcessErrorContext,
  type VcsProcessExitFailureKind,
  VcsProcessExitError,
  VcsProcessMissingExitCodeError,
  VcsProcessOutputLimitError,
  VcsProcessOutputReadError,
  VcsProcessSpawnError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import type { SourceControlProcessInput } from "@t3tools/source-control-core/server/SourceControlHost";
import { VcsBackgroundWork, VcsCheckpointPreparation } from "@t3tools/vcs-core/server/VcsHost";

import * as ProcessRunner from "../processRunner.ts";

export interface VcsProcessInput {
  readonly operation: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell?: ProcessRunner.ProcessRunInput["shell"];
  readonly cwd: string;
  readonly spawnCwd?: string;
  readonly stdin?: string;
  readonly onStdoutChunk?: (chunk: Uint8Array) => void;
  readonly onSpawn?: () => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly outputMode?: ProcessRunner.ProcessRunInput["outputMode"];
  readonly appendTruncationMarker?: boolean;
  readonly classifyFailure?: SourceControlProcessInput["classifyFailure"];
  readonly notFoundDetail?: string;
  readonly concurrency?: SourceControlProcessInput["concurrency"];
  /** "vcs" reserves the VCS process pool (Lore, Git, external VCS plugins); "external" uses the forge CLI pool. */
  readonly lane?: "vcs" | "external";
}

export interface VcsProcessOutput {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

export class VcsProcess extends Context.Service<
  VcsProcess,
  {
    readonly run: (input: VcsProcessInput) => Effect.Effect<VcsProcessOutput, VcsError>;
  }
>()("t3/vcs/VcsProcess") {}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const OUTPUT_TRUNCATED_MARKER = "\n\n[truncated]";
const VCS_PROCESS_CONCURRENCY = 8;
// Forge CLIs can take seconds per call; cap them together so VCS commands keep slots.
const EXTERNAL_PROCESS_CONCURRENCY = VCS_PROCESS_CONCURRENCY / 2;

/**
 * Background external CLI calls (such as pull request sync sweeps) get slots of their own
 * and take none from foreground reads or VCS commands.
 */
export const Background = Context.Reference<boolean>("t3/vcs/VcsProcess/Background", {
  defaultValue: () => false,
});

export const BackgroundVcsWork = VcsBackgroundWork;
export const CheckpointPreparation = VcsCheckpointPreparation;

const classifyNonZeroExit = (
  stderr: string,
  classifyFailure: VcsProcessInput["classifyFailure"],
): VcsProcessExitFailureKind => {
  const normalized = stderr.toLowerCase();
  const commandKind = classifyFailure?.(stderr) ?? null;

  if (
    commandKind === "authentication" ||
    normalized.includes("authentication failed") ||
    normalized.includes("not logged in") ||
    normalized.includes("no oauth token") ||
    normalized.includes("unauthorized")
  ) {
    return "authentication";
  }

  if (
    commandKind === "rate-limited" ||
    normalized.includes("api rate limit") ||
    normalized.includes("rate limit exceeded") ||
    normalized.includes("secondary rate limit") ||
    normalized.includes("too many requests") ||
    normalized.includes("http 429")
  ) {
    return "rate-limited";
  }

  return commandKind ?? "command-failed";
};

export const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const vcsProcesses = yield* Semaphore.make(VCS_PROCESS_CONCURRENCY);
  const externalProcesses = yield* Semaphore.make(EXTERNAL_PROCESS_CONCURRENCY);
  const backgroundExternalProcesses = yield* Semaphore.make(EXTERNAL_PROCESS_CONCURRENCY - 1);
  const backgroundVcsProcesses = yield* Semaphore.make(2);
  const keyedProcesses = new Map<string, Semaphore.Semaphore>();

  const keyedPermit = (concurrency: NonNullable<VcsProcessInput["concurrency"]>) => {
    let semaphore = keyedProcesses.get(concurrency.key);
    if (semaphore === undefined) {
      semaphore = Semaphore.makeUnsafe(concurrency.limit);
      keyedProcesses.set(concurrency.key, semaphore);
    }
    return semaphore.withPermits(1);
  };

  const spawn = Effect.fn("VcsProcess.spawn")(function* (
    input: VcsProcessInput,
    baseError: VcsProcessErrorContext,
  ) {
    return yield* processRunner
      .run({
        command: input.command,
        args: input.args,
        ...(input.shell !== undefined ? { shell: input.shell } : {}),
        cwd: input.cwd,
        ...(input.spawnCwd !== undefined ? { spawnCwd: input.spawnCwd } : {}),
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        ...(input.onStdoutChunk !== undefined ? { onStdoutChunk: input.onStdoutChunk } : {}),
        ...(input.onSpawn !== undefined ? { onSpawn: input.onSpawn } : {}),
        env: {
          // glab can wait on gitlab.com for updates even on --version. Older releases
          // only read CHECK_UPDATE, while newer ones prefer GLAB_CHECK_UPDATE.
          ...(input.command === "glab"
            ? { CHECK_UPDATE: "false", GLAB_CHECK_UPDATE: "false" }
            : {}),
          ...input.env,
        },
        timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        outputMode: input.outputMode ?? "truncate",
        truncatedMarker: input.appendTruncationMarker ? OUTPUT_TRUNCATED_MARKER : "",
        timeoutBehavior: "error",
      })
      .pipe(
        Effect.mapError(
          Match.valueTags({
            ProcessSpawnError: (error) =>
              VcsProcessSpawnError.fromProcessSpawnError(baseError, error),
            ProcessOutputLimitError: (error) =>
              new VcsProcessOutputLimitError({
                ...baseError,
                stream: error.stream,
                maxBytes: error.maxBytes,
                observedBytes: error.observedBytes,
              }),
            ProcessTimeoutError: (error) =>
              VcsProcessTimeoutError.fromProcessTimeoutError(baseError, error),
            ProcessStdinError: (error) =>
              new VcsProcessStdinWriteError({
                ...baseError,
                stdinBytes: error.stdinBytes,
                cause: error.cause,
              }),
            ProcessReadError: (error) =>
              new VcsProcessOutputReadError({
                ...baseError,
                stream: error.stream,
                cause: error.cause,
              }),
          }),
        ),
      );
  });

  const runUnbounded = Effect.fn("VcsProcess.runUnbounded")(function* (input: VcsProcessInput) {
    const baseError = {
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      argumentCount: input.args.length,
    };

    const result = yield* spawn(input, baseError);

    if (result.code === null) {
      return yield* new VcsProcessMissingExitCodeError(baseError);
    }

    if (!input.allowNonZeroExit && result.code !== 0) {
      const failureKind = classifyNonZeroExit(result.stderr, input.classifyFailure);
      return yield* VcsProcessExitError.fromProcessExit(
        baseError,
        {
          exitCode: result.code,
          stderr: result.stderr,
          stderrTruncated: result.stderrTruncated,
        },
        failureKind,
        input.notFoundDetail === undefined ? {} : { notFoundDetail: input.notFoundDetail },
      );
    }

    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      stdoutInvalidUtf8: result.stdoutInvalidUtf8 ?? false,
      stderrInvalidUtf8: result.stderrInvalidUtf8 ?? false,
    } satisfies VcsProcessOutput;
  });

  const run = Effect.fn("VcsProcess.run")(function* (input: VcsProcessInput) {
    const isVcsLane = input.lane === "vcs";
    if (isVcsLane && (yield* VcsCheckpointPreparation)) {
      return yield* runUnbounded(input);
    }
    const bounded = vcsProcesses.withPermits(1)(runUnbounded(input));
    const background = !isVcsLane && (yield* Background);
    const shared = isVcsLane
      ? bounded
      : background
        ? runUnbounded(input)
        : externalProcesses.withPermits(1)(bounded);
    const keyed = input.concurrency === undefined ? shared : keyedPermit(input.concurrency)(shared);
    if (isVcsLane && (yield* VcsBackgroundWork)) {
      return yield* backgroundVcsProcesses.withPermit(keyed);
    }
    return yield* background ? backgroundExternalProcesses.withPermits(1)(keyed) : keyed;
  });

  return VcsProcess.of({ run });
});

export const layer = Layer.effect(VcsProcess, make).pipe(Layer.provide(ProcessRunner.layer));

const INHERITED_REPOSITORY_ENV_KEYS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "LORE_DIR",
]);

/** Clears inherited repository-selector env vars so child commands target their own cwd. */
export const unsetInheritedRepositoryEnv = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const isWin = platform === "win32";
  const result: NodeJS.ProcessEnv = {};
  for (const name in inherited) {
    if (INHERITED_REPOSITORY_ENV_KEYS.has(isWin ? name.toUpperCase() : name)) {
      result[name] = undefined;
    }
  }
  return result;
};
