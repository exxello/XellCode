import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { VcsProcessExitError, VcsProcessSpawnError } from "@t3tools/contracts/vcs";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "./VcsProcess.ts";

const provideLive = Effect.provide(VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)));

const run = (input: VcsProcess.VcsProcessInput) =>
  Effect.flatMap(VcsProcess.VcsProcess, (vcsProcess) => vcsProcess.run(input));

describe("VcsProcess.run", () => {
  it.effect("bounds a burst of processes that share a concurrency key", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const starts = yield* Queue.unbounded<void>();
      const active = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const total = yield* Ref.make(0);
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(active, (n) => n + 1);
                yield* Ref.update(peak, (n) => Math.max(n, count));
                yield* Ref.update(total, (n) => n + 1);
                yield* Queue.offer(starts, undefined);
                yield* Deferred.await(gate);
                yield* Ref.update(active, (n) => n - 1);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const burst = yield* Effect.forEach(
        Array.from({ length: 32 }),
        () =>
          service.run({
            operation: "synthetic.keyed",
            command: "lore",
            args: ["status"],
            cwd: "/workspace",
            lane: "vcs",
            concurrency: { key: "repo:/workspace", limit: 4 },
          }),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);

      yield* Effect.all(Array.from({ length: 4 }, () => Queue.take(starts)));
      yield* Effect.yieldNow;
      expect(yield* Queue.size(starts)).toBe(0);
      expect(yield* Ref.get(peak)).toBe(4);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(burst);
      expect(yield* Ref.get(total)).toBe(32);
      expect(yield* Ref.get(peak)).toBe(4);
    }),
  );

  it.effect("leaves VCS commands a slot while slow external forge CLI processes are running", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.gen(function* () {
                if (input.command !== "lore") yield* Deferred.await(gate);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const forgeRuns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        service
          .run({
            operation: "synthetic.forge.listChangeRequests",
            command: "tea",
            args: ["pulls", "list"],
            cwd: "/workspace",
            lane: "external",
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      const vcsCommand = yield* service
        .run({
          operation: "synthetic.vcs.status",
          command: "lore",
          args: ["status"],
          cwd: "/workspace",
          lane: "vcs",
        })
        .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");

      const vcsResult = yield* Fiber.join(vcsCommand);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.joinAll(forgeRuns);
      expect(
        Option.isSome(vcsResult),
        "VCS command waited behind external forge CLI runs that held every process slot",
      ).toBe(true);
    }),
  );

  it.effect("classifies authentication failures without retaining stderr", () =>
    Effect.gen(function* () {
      const secretStderr = "authentication failed for token super-secret-token";
      const error = yield* run({
        operation: "test.authentication",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", secretStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        operation: "test.authentication",
        command: "node",
        exitCode: 1,
        detail: "Authentication failed.",
        failureKind: "authentication",
        stderrLength: secretStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(secretStderr);
      expect(error.message).not.toContain("super-secret-token");
    }).pipe(provideLive),
  );

  it.effect("classifies API rate limits without retaining provider stderr", () =>
    Effect.gen(function* () {
      const providerStderr =
        "GraphQL: API rate limit already exceeded for user ID 51714798 and token secret-value.";
      const error = yield* run({
        operation: "test.rate-limit",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", providerStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        command: "node",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
        stderrLength: providerStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(providerStderr);
      expect(error.message).not.toContain("secret-value");
    }).pipe(provideLive),
  );

  it.effect("retains spawn causes without exposing process arguments in the error message", () =>
    Effect.gen(function* () {
      const secretArgument = "--token=super-secret-token";
      const error = yield* run({
        operation: "test.spawn",
        command: "definitely-not-a-t3code-executable",
        args: [secretArgument],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessSpawnError);
      expect(error).toMatchObject({
        operation: "test.spawn",
        command: "definitely-not-a-t3code-executable",
        argumentCount: 1,
      });
      expect(error).toHaveProperty("cause");
      expect(error.message).not.toContain(secretArgument);
    }).pipe(provideLive),
  );

  it.effect("streams all stdout bytes beyond the buffered output cap", () =>
    Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      const result = yield* run({
        operation: "test.streaming",
        command: "node",
        args: ["-e", 'process.stdout.write("a".repeat(20_000))'],
        cwd: process.cwd(),
        maxOutputBytes: 1_024,
        onStdoutChunk: (chunk) => {
          chunks.push(chunk);
        },
      });

      const streamedBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      expect(streamedBytes).toBe(20_000);
      expect(result.stdoutTruncated).toBe(true);
    }).pipe(provideLive),
  );

  it("clears inherited repository-selector environment variables across VCS tools", () => {
    const cleared = VcsProcess.unsetInheritedRepositoryEnv(
      {
        PATH: "/usr/bin",
        GIT_DIR: "/other/.git",
        GIT_WORK_TREE: "/other",
        LORE_DIR: "/other/.lore",
      },
      "linux",
    );
    expect(cleared).toEqual({
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      LORE_DIR: undefined,
    });
  });
});
