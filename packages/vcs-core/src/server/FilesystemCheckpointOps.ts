// oxlint-disable effecttsgo/node-builtin-import -- content-addressed snapshot I/O uses crypto and fs/promises directly for speed
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { createTwoFilesPatch } from "diff";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { VcsCheckpointStorageError, VcsProcessTimeoutError } from "@t3tools/contracts/vcs";

import { DEFAULT_CHECKPOINT_IGNORED_DIR_NAMES, walkWorkspaceFiles } from "./ignoreMatcher.ts";
import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES, type VcsCheckpointOps } from "./VcsDriver.ts";

/** Skip storing raw blobs larger than this so game/media binary assets never bloat checkpoints. */
const MAX_SNAPSHOT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_DIFF_TEXT_BYTES = 2 * 1024 * 1024;
/** Match Git's bounded staging behavior so large Perforce/Lore workspaces never wedge a thread lane. */
const DEFAULT_CAPTURE_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CAPTURE_FILES = 25_000;
const DEFAULT_MAX_CAPTURE_NEW_BLOB_BYTES = 128 * 1024 * 1024;
const MAX_KNOWN_BLOB_CACHE_ENTRIES = 100_000;

const isVcsProcessTimeoutError = Schema.is(VcsProcessTimeoutError);

interface SnapshotFileEntry {
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly binary: boolean;
  readonly blobStored: boolean;
}

interface SnapshotManifest {
  readonly id: string;
  readonly capturedAt: string;
  readonly head: string;
  readonly files: Readonly<Record<string, SnapshotFileEntry>>;
}

export interface FilesystemCheckpointOpsOptions {
  readonly stateDir: string;
  readonly metadataDirNames: ReadonlyArray<string>;
  readonly ignoreFileNames: ReadonlyArray<string>;
  readonly defaultIgnoredDirNames?: ReadonlyArray<string>;
  readonly captureTimeoutMs?: number;
  readonly maxCaptureFiles?: number;
  readonly maxCaptureNewBlobBytes?: number;
  readonly readCurrentHead?: (cwd: string) => Effect.Effect<string | null>;
}

let tempWriteCounter = 0;

function sha256Hex(data: Buffer | string): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function looksBinary(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function repoBucketDir(stateDir: string, cwd: string): string {
  return NodePath.join(stateDir, "vcs-checkpoints", sha256Hex(NodePath.resolve(cwd)).slice(0, 24));
}

function refFilePath(bucketDir: string, ref: string): string {
  return NodePath.join(bucketDir, "refs", `${sha256Hex(ref)}.json`);
}

function blobFilePath(bucketDir: string, hash: string): string {
  return NodePath.join(bucketDir, "blobs", hash.slice(0, 2), hash);
}

function manifestFilePath(bucketDir: string, id: string): string {
  return NodePath.join(bucketDir, "manifests", `${id}.json`);
}

async function readJsonOrNull<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await NodeFSP.readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function writeAtomicJson(filePath: string, value: unknown, nonce: number): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  tempWriteCounter += 1;
  const tmp = `${filePath}.${process.pid}.${nonce}.${tempWriteCounter}.tmp`;
  try {
    await NodeFSP.writeFile(tmp, JSON.stringify(value), "utf8");
    await NodeFSP.rename(tmp, filePath);
  } catch (error) {
    await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeImmutableBlob(blobPath: string, content: Buffer, nonce: number): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(blobPath), { recursive: true });
  tempWriteCounter += 1;
  const tmp = `${blobPath}.${process.pid}.${nonce}.${tempWriteCounter}.tmp`;
  try {
    await NodeFSP.writeFile(tmp, content);
    await NodeFSP.rename(tmp, blobPath);
  } catch (error) {
    await NodeFSP.rm(tmp, { force: true }).catch(() => undefined);
    // Content-addressed blobs are immutable; a concurrent writer placing the same hash is a success.
    const exists = await NodeFSP.access(blobPath).then(
      () => true,
      () => false,
    );
    if (!exists) throw error;
  }
}

async function readManifestByRef(bucketDir: string, ref: string): Promise<SnapshotManifest | null> {
  const pointer = await readJsonOrNull<{ readonly id: string }>(refFilePath(bucketDir, ref));
  if (!pointer?.id) return null;
  return readJsonOrNull<SnapshotManifest>(manifestFilePath(bucketDir, pointer.id));
}

function manifestFilesEqual(
  a: Readonly<Record<string, SnapshotFileEntry>>,
  b: Readonly<Record<string, SnapshotFileEntry>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const entryA = a[key];
    const entryB = b[key];
    if (!entryA || !entryB || entryA.sha256 !== entryB.sha256 || entryA.size !== entryB.size) {
      return false;
    }
  }
  return true;
}

function countPatchStats(patch: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) insertions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { insertions, deletions };
}

function throwIfSignalAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason ?? new Error("Filesystem checkpoint capture aborted.");
}

/**
 * VCS-agnostic, content-addressed filesystem checkpoint engine.
 * Lets Perforce, Epic Lore, and any third-party VCS plugin support turn diffs and rollback
 * without relying on Git hidden refs or Git plumbing.
 */
export function makeFilesystemCheckpointOps(
  options: FilesystemCheckpointOpsOptions,
): VcsCheckpointOps {
  const {
    stateDir,
    metadataDirNames,
    ignoreFileNames,
    defaultIgnoredDirNames = DEFAULT_CHECKPOINT_IGNORED_DIR_NAMES,
    captureTimeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS,
    maxCaptureFiles = DEFAULT_MAX_CAPTURE_FILES,
    maxCaptureNewBlobBytes = DEFAULT_MAX_CAPTURE_NEW_BLOB_BYTES,
    readCurrentHead,
  } = options;
  const latestManifestByBucket = new Map<string, SnapshotManifest>();
  const knownBlobPaths = new Set<string>();

  const rememberBlob = (blobPath: string) => {
    if (knownBlobPaths.size >= MAX_KNOWN_BLOB_CACHE_ENTRIES) {
      knownBlobPaths.clear();
    }
    knownBlobPaths.add(blobPath);
  };

  const blobExists = async (blobPath: string): Promise<boolean> => {
    if (knownBlobPaths.has(blobPath)) return true;
    const exists = await NodeFSP.access(blobPath).then(
      () => true,
      () => false,
    );
    if (exists) rememberBlob(blobPath);
    return exists;
  };

  const currentHead = (cwd: string) =>
    readCurrentHead
      ? readCurrentHead(cwd).pipe(Effect.orElseSucceed(() => ""))
      : Effect.succeed("");

  const budgetExceededError = (operation: string, cwd: string) =>
    new VcsProcessTimeoutError({
      operation,
      command: "filesystem-checkpoint",
      cwd,
      timeoutMs: captureTimeoutMs,
    });

  const mapCaptureError = (operation: string, cwd: string, cause: unknown) =>
    isVcsProcessTimeoutError(cause)
      ? cause
      : new VcsCheckpointStorageError({
          operation,
          cwd,
          stage: "publish",
          cause,
        });

  const captureSnapshot = async (
    operation: string,
    cwd: string,
    head: string,
    nowMs: number,
    signal: AbortSignal,
    previousManifest: SnapshotManifest | null,
    excludePaths?: ReadonlyArray<string>,
  ): Promise<SnapshotManifest> => {
    throwIfSignalAborted(signal);
    const bucketDir = repoBucketDir(stateDir, cwd);
    const { paths, truncated } = await walkWorkspaceFiles({
      rootDir: cwd,
      metadataDirNames,
      ignoreFileNames,
      defaultIgnoredDirNames,
      maxFiles: maxCaptureFiles,
      signal,
      ...(excludePaths ? { excludePaths } : {}),
    });
    if (truncated) {
      throw budgetExceededError(operation, cwd);
    }

    const statCacheSource = previousManifest ?? latestManifestByBucket.get(bucketDir) ?? null;
    const files: Record<string, SnapshotFileEntry> = {};
    let newBlobBytes = 0;

    for (const relPath of paths) {
      throwIfSignalAborted(signal);
      const absPath = NodePath.join(cwd, relPath);
      try {
        const stat = await NodeFSP.lstat(absPath);
        if (!stat.isFile()) continue;
        if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
          files[relPath] = {
            sha256: sha256Hex(`large:${stat.size}:${stat.mtimeMs}`),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            binary: true,
            blobStored: false,
          };
          continue;
        }
        const cached = statCacheSource?.files[relPath];
        if (
          cached !== undefined &&
          cached.blobStored &&
          cached.size === stat.size &&
          cached.mtimeMs !== undefined &&
          cached.mtimeMs === stat.mtimeMs &&
          (await blobExists(blobFilePath(bucketDir, cached.sha256)))
        ) {
          files[relPath] = cached;
          continue;
        }
        if (newBlobBytes + stat.size > maxCaptureNewBlobBytes) {
          throw budgetExceededError(operation, cwd);
        }
        const buf = await NodeFSP.readFile(absPath);
        throwIfSignalAborted(signal);
        const hash = sha256Hex(buf);
        const binary = looksBinary(buf);
        const blobPath = blobFilePath(bucketDir, hash);
        if (!(await blobExists(blobPath))) {
          if (newBlobBytes + buf.length > maxCaptureNewBlobBytes) {
            throw budgetExceededError(operation, cwd);
          }
          await writeImmutableBlob(blobPath, buf, nowMs);
          rememberBlob(blobPath);
          newBlobBytes += buf.length;
        }
        files[relPath] = {
          sha256: hash,
          size: buf.length,
          mtimeMs: stat.mtimeMs,
          binary,
          blobStored: true,
        };
      } catch (error) {
        if (isVcsProcessTimeoutError(error) || signal.aborted) {
          throw error;
        }
        // File disappeared or became unreadable mid-capture; skip it.
      }
    }

    throwIfSignalAborted(signal);
    const capturedAt = String(Math.floor(nowMs / 1000));
    const id = sha256Hex(JSON.stringify({ head, files }));
    const manifest: SnapshotManifest = { id, capturedAt, head, files };
    await writeAtomicJson(manifestFilePath(bucketDir, id), manifest, nowMs);
    latestManifestByBucket.set(bucketDir, manifest);
    return manifest;
  };

  return {
    captureCheckpoint: Effect.fn("FilesystemCheckpointOps.captureCheckpoint")(function* (input) {
      const operation = "FilesystemCheckpointOps.captureCheckpoint";
      const head = (yield* currentHead(input.cwd)) ?? "";
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const bucketDir = repoBucketDir(stateDir, input.cwd);
          const prev = input.previousCheckpointRef
            ? await readManifestByRef(bucketDir, input.previousCheckpointRef)
            : null;
          const manifest = await captureSnapshot(
            operation,
            input.cwd,
            head,
            nowMs,
            signal,
            prev,
            input.excludePaths,
          );
          await writeAtomicJson(
            refFilePath(bucketDir, input.checkpointRef),
            { id: manifest.id },
            nowMs,
          );
          if (!prev) return null;
          return {
            from: prev.id,
            to: manifest.id,
            fromCapturedAt: prev.capturedAt,
            startHead: prev.head,
            endHead: manifest.head,
            unchanged: manifestFilesEqual(prev.files, manifest.files),
          };
        },
        catch: (cause) => mapCaptureError(operation, input.cwd, cause),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.millis(captureTimeoutMs),
          orElse: () => Effect.fail(budgetExceededError(operation, input.cwd)),
        }),
      );
    }),

    resolveCleanHead: () => Effect.succeed(null),

    captureHeadCheckpoint: Effect.fn("FilesystemCheckpointOps.captureHeadCheckpoint")(
      function* (input) {
        const operation = "FilesystemCheckpointOps.captureHeadCheckpoint";
        const nowMs = yield* Clock.currentTimeMillis;
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const bucketDir = repoBucketDir(stateDir, input.cwd);
            const manifest = await captureSnapshot(
              operation,
              input.cwd,
              input.head,
              nowMs,
              signal,
              null,
            );
            await writeAtomicJson(
              refFilePath(bucketDir, input.checkpointRef),
              { id: manifest.id },
              nowMs,
            );
          },
          catch: (cause) => mapCaptureError(operation, input.cwd, cause),
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(captureTimeoutMs),
            orElse: () => Effect.fail(budgetExceededError(operation, input.cwd)),
          }),
        );
      },
    ),

    hasCheckpointRef: Effect.fn("FilesystemCheckpointOps.hasCheckpointRef")(function* (input) {
      return yield* Effect.tryPromise({
        try: async () => {
          const bucketDir = repoBucketDir(stateDir, input.cwd);
          return (await readManifestByRef(bucketDir, input.checkpointRef)) !== null;
        },
        catch: (cause) =>
          new VcsCheckpointStorageError({
            operation: "FilesystemCheckpointOps.hasCheckpointRef",
            cwd: input.cwd,
            stage: "isolate",
            cause,
          }),
      });
    }),

    copyCheckpointRef: Effect.fn("FilesystemCheckpointOps.copyCheckpointRef")(function* (input) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* Effect.tryPromise({
        try: async () => {
          const bucketDir = repoBucketDir(stateDir, input.cwd);
          const existing = await readManifestByRef(bucketDir, input.toCheckpointRef);
          if (existing) return true;
          const source = await readManifestByRef(bucketDir, input.fromCheckpointRef);
          if (!source) return false;
          await writeAtomicJson(
            refFilePath(bucketDir, input.toCheckpointRef),
            { id: source.id },
            nowMs,
          );
          return true;
        },
        catch: (cause) =>
          new VcsCheckpointStorageError({
            operation: "FilesystemCheckpointOps.copyCheckpointRef",
            cwd: input.cwd,
            stage: "publish",
            cause,
          }),
      });
    }),

    copyCheckpointRefIfUnchanged: Effect.fn("FilesystemCheckpointOps.copyCheckpointRefIfUnchanged")(
      function* (input) {
        const nowMs = yield* Clock.currentTimeMillis;
        return yield* Effect.tryPromise({
          try: async (signal) => {
            const bucketDir = repoBucketDir(stateDir, input.cwd);
            const source = await readManifestByRef(bucketDir, input.fromCheckpointRef);
            if (!source) return false;
            const { paths, truncated } = await walkWorkspaceFiles({
              rootDir: input.cwd,
              metadataDirNames,
              ignoreFileNames,
              defaultIgnoredDirNames,
              maxFiles: maxCaptureFiles,
              signal,
              ...(input.excludePaths ? { excludePaths: input.excludePaths } : {}),
            });
            if (truncated) return false;
            const sourceCount = Object.keys(source.files).length;
            let matchedFiles = 0;
            for (const relPath of paths) {
              throwIfSignalAborted(signal);
              const stat = await NodeFSP.lstat(NodePath.join(input.cwd, relPath)).catch(() => null);
              if (!stat?.isFile()) continue;
              const previous = source.files[relPath];
              if (
                previous === undefined ||
                previous.mtimeMs === undefined ||
                previous.size !== stat.size ||
                previous.mtimeMs !== stat.mtimeMs
              ) {
                return false;
              }
              matchedFiles += 1;
            }
            if (matchedFiles !== sourceCount) return false;
            await writeAtomicJson(
              refFilePath(bucketDir, input.toCheckpointRef),
              { id: source.id },
              nowMs,
            );
            return true;
          },
          catch: (cause) =>
            new VcsCheckpointStorageError({
              operation: "FilesystemCheckpointOps.copyCheckpointRefIfUnchanged",
              cwd: input.cwd,
              stage: "publish",
              cause,
            }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(Math.min(captureTimeoutMs, 5_000)),
            orElse: () => Effect.succeed(false),
          }),
          Effect.orElseSucceed(() => false),
        );
      },
    ),

    restoreCheckpoint: Effect.fn("FilesystemCheckpointOps.restoreCheckpoint")(function* (input) {
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const bucketDir = repoBucketDir(stateDir, input.cwd);
          const target = await readManifestByRef(bucketDir, input.checkpointRef);
          if (!target) return false;

          const current = await walkWorkspaceFiles({
            rootDir: input.cwd,
            metadataDirNames,
            ignoreFileNames,
            defaultIgnoredDirNames,
            maxFiles: maxCaptureFiles,
            signal,
            ...(input.excludePaths ? { excludePaths: input.excludePaths } : {}),
          });
          if (current.truncated) {
            throw new Error(
              `Workspace exceeded filesystem checkpoint file limit (${maxCaptureFiles}) during restore.`,
            );
          }

          for (const relPath of current.paths) {
            throwIfSignalAborted(signal);
            if (!Object.hasOwn(target.files, relPath)) {
              await NodeFSP.rm(NodePath.join(input.cwd, relPath), { force: true });
            }
          }

          for (const [relPath, entry] of Object.entries(target.files)) {
            throwIfSignalAborted(signal);
            if (!entry.blobStored) continue;
            const blobPath = blobFilePath(bucketDir, entry.sha256);
            const destPath = NodePath.join(input.cwd, relPath);
            await NodeFSP.mkdir(NodePath.dirname(destPath), { recursive: true });
            const contents = await NodeFSP.readFile(blobPath);
            await NodeFSP.writeFile(destPath, contents);
          }

          latestManifestByBucket.delete(bucketDir);
          return true;
        },
        catch: (cause) =>
          new VcsCheckpointStorageError({
            operation: "FilesystemCheckpointOps.restoreCheckpoint",
            cwd: input.cwd,
            stage: "publish",
            cause,
          }),
      });
    }),

    saveIndex: () => Effect.succeed(Effect.void),

    diffCheckpoints: Effect.fn("FilesystemCheckpointOps.diffCheckpoints")(function* (input) {
      return yield* Effect.tryPromise({
        try: async () => {
          if (input.filePaths !== undefined && input.filePaths.length === 0) {
            return "";
          }
          const bucketDir = repoBucketDir(stateDir, input.cwd);
          const fromManifest = input.range
            ? await readJsonOrNull<SnapshotManifest>(manifestFilePath(bucketDir, input.range.from))
            : await readManifestByRef(bucketDir, input.fromCheckpointRef);
          const toManifest = input.range
            ? await readJsonOrNull<SnapshotManifest>(manifestFilePath(bucketDir, input.range.to))
            : await readManifestByRef(bucketDir, input.toCheckpointRef);

          if (!fromManifest || !toManifest) return "";

          const excludePrefixes = (input.excludePaths ?? [])
            .map((p) => p.replaceAll("\\", "/").replace(/^\/+|\/+$/g, ""))
            .filter((p) => p.length > 0);
          const allowedPaths = input.filePaths ? new Set(input.filePaths) : null;

          const allPaths = Array.from(
            new Set([...Object.keys(fromManifest.files), ...Object.keys(toManifest.files)]),
          ).toSorted();

          const maxBytes = input.maxOutputBytes ?? CHECKPOINT_DIFF_MAX_OUTPUT_BYTES;
          const chunks: string[] = [];
          let totalBytes = 0;

          for (const relPath of allPaths) {
            if (allowedPaths && !allowedPaths.has(relPath)) continue;
            if (
              excludePrefixes.some(
                (prefix) => relPath === prefix || relPath.startsWith(`${prefix}/`),
              )
            ) {
              continue;
            }
            const before = fromManifest.files[relPath];
            const after = toManifest.files[relPath];
            if (before && after && before.sha256 === after.sha256) continue;

            const isBinary = Boolean(before?.binary || after?.binary);
            if (input.format === "numstat") {
              if (isBinary || (before && !before.blobStored) || (after && !after.blobStored)) {
                chunks.push(`-\t-\t${relPath}\n`);
                continue;
              }
              const oldText =
                before && before.size <= MAX_DIFF_TEXT_BYTES
                  ? await NodeFSP.readFile(blobFilePath(bucketDir, before.sha256), "utf8")
                  : "";
              const newText =
                after && after.size <= MAX_DIFF_TEXT_BYTES
                  ? await NodeFSP.readFile(blobFilePath(bucketDir, after.sha256), "utf8")
                  : "";
              const patch = createTwoFilesPatch(
                `a/${relPath}`,
                `b/${relPath}`,
                oldText,
                newText,
                "",
                "",
                { ignoreWhitespace: input.ignoreWhitespace },
              );
              const { insertions, deletions } = countPatchStats(patch);
              chunks.push(`${insertions}\t${deletions}\t${relPath}\n`);
              continue;
            }

            let filePatch: string;
            if (isBinary || (before && !before.blobStored) || (after && !after.blobStored)) {
              filePatch = `diff --git a/${relPath} b/${relPath}\nBinary files a/${relPath} and b/${relPath} differ\n`;
            } else {
              const oldText =
                before && before.size <= MAX_DIFF_TEXT_BYTES
                  ? await NodeFSP.readFile(blobFilePath(bucketDir, before.sha256), "utf8")
                  : "";
              const newText =
                after && after.size <= MAX_DIFF_TEXT_BYTES
                  ? await NodeFSP.readFile(blobFilePath(bucketDir, after.sha256), "utf8")
                  : "";
              const rawPatch = createTwoFilesPatch(
                `a/${relPath}`,
                `b/${relPath}`,
                oldText,
                newText,
                "",
                "",
                { ignoreWhitespace: input.ignoreWhitespace },
              );
              const withoutHeader = rawPatch.replace(/^===+\r?\n/, "");
              filePatch = `diff --git a/${relPath} b/${relPath}\n${withoutHeader}`;
            }

            const chunkBytes = Buffer.byteLength(filePatch, "utf8");
            if (totalBytes + chunkBytes > maxBytes) break;
            chunks.push(filePatch);
            totalBytes += chunkBytes;
          }

          return chunks.join("");
        },
        catch: (cause) =>
          new VcsCheckpointStorageError({
            operation: "FilesystemCheckpointOps.diffCheckpoints",
            cwd: input.cwd,
            stage: "isolate",
            cause,
          }),
      });
    }),

    listAuthoredPaths: () => Effect.succeed(null),

    deleteCheckpointRefs: Effect.fn("FilesystemCheckpointOps.deleteCheckpointRefs")(
      function* (input) {
        return yield* Effect.tryPromise({
          try: async () => {
            const bucketDir = repoBucketDir(stateDir, input.cwd);
            for (const ref of input.checkpointRefs) {
              await NodeFSP.rm(refFilePath(bucketDir, ref), { force: true });
            }
          },
          catch: (cause) =>
            new VcsCheckpointStorageError({
              operation: "FilesystemCheckpointOps.deleteCheckpointRefs",
              cwd: input.cwd,
              stage: "publish",
              cause,
            }),
        });
      },
    ),
  };
}
