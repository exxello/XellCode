import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

const STDERR_TAIL_CHARS = 2000;
const encodeFolders = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * Removing a worktree with `node_modules` in the server process would stall its other file I/O
 * for minutes. A child process removes the folders instead, or leaves them as they were and
 * returns why (see `@t3tools/vcs-core/server/worktreeContentsWorker`).
 */
export const runRemovalWorker = Effect.fn("WorktreeRemovalWorker.run")(function* (
  args: ReadonlyArray<string>,
  stdin?: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  const child = yield* spawner.spawn(
    ChildProcess.make(
      yield* HostProcess.ExecutablePath,
      [...((yield* HostProcess.IsExecutable) ? [] : [entry]), ...args],
      {
        env: { ...(yield* HostProcess.Environment), ELECTRON_RUN_AS_NODE: "1" },
        stdin:
          stdin === undefined
            ? "ignore"
            : { stream: Stream.encodeText(Stream.make(stdin)), endOnDone: true },
        stdout: "ignore",
        stderr: "pipe",
      },
    ),
  );
  const [stderr, exitCode] = yield* Effect.all(
    [child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: 2 },
  );
  return exitCode === 0
    ? undefined
    : stderr.trim().slice(-STDERR_TAIL_CHARS) || `exited with code ${exitCode}`;
}, Effect.scoped);

export class RebuildableFoldersRemovalError extends Schema.TaggedError<RebuildableFoldersRemovalError>()(
  "RebuildableFoldersRemovalError",
  { worktreePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not delete installed packages and build output";
  }
}

/** Deletes folders inside a worktree that stays (see `removeRebuildableFolders`). */
export const removeWorktreeRebuildableFolders = Effect.fn(
  "WorktreeRemovalWorker.removeRebuildableFolders",
)(function* (worktreePath: string, folders: ReadonlyArray<string>) {
  const failed = (cause: unknown) => new RebuildableFoldersRemovalError({ worktreePath, cause });
  const failure = yield* runRemovalWorker(
    ["__remove-rebuildable-folders"],
    yield* encodeFolders(folders).pipe(Effect.orDie),
  ).pipe(
    Effect.mapError(failed),
    // Synchronous spawn throws arrive as defects.
    Effect.catchDefect((cause) => Effect.fail(failed(cause))),
  );
  if (failure !== undefined) return yield* failed(failure);
});
