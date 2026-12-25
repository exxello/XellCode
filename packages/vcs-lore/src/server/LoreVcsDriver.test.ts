// oxlint-disable effecttsgo/node-builtin-import -- test fixtures create temporary Lore repository folders on disk
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  VcsHost,
  type VcsProcessRunInput,
  type VcsProcessRunOutput,
} from "@t3tools/vcs-core/server/VcsHost";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { assert, describe, it } from "@effect/vitest";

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
} from "./loreParsers.ts";
import { makeLoreVcsDriver } from "./LoreVcsDriver.ts";

const ndjson = (...events: Array<{ tagName: string; data: Record<string, unknown> }>) =>
  events.map((event) => JSON.stringify(event)).join("\n") + "\n";

const makeTestHostLayer = (
  tempRoot: string,
  handler: (input: VcsProcessRunInput) => VcsProcessRunOutput,
) =>
  Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(VcsHost, {
      process: {
        run: (input) => Effect.sync(() => handler(input)),
      },
      config: {
        cwd: tempRoot,
        baseDir: NodePath.join(tempRoot, ".t3"),
        stateDir: NodePath.join(tempRoot, ".t3", "state"),
        secretsDir: NodePath.join(tempRoot, ".t3", "secrets"),
        worktreesDir: NodePath.join(tempRoot, ".t3", "worktrees"),
        worktreeCheckoutCacheDir: NodePath.join(tempRoot, ".t3", "cache"),
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      },
      isServerInternalPath: () => Effect.succeed(false),
      resolveWorktreesDirectory: () => NodePath.join(tempRoot, ".t3", "worktrees"),
      recordCommandMetric: (_op, eff) => eff,
      fileSystem: undefined as never,
      path: undefined as never,
      platform: HostProcess.Platform.defaultValue(),
      homeDirectory: tempRoot,
      env: {},
    }),
  );

describe("loreParsers", () => {
  it("parses status revision, file, summary, and complete events", () => {
    const stdout = ndjson(
      {
        tagName: "repositoryStatusRevision",
        data: {
          repository: "a".repeat(64),
          branch: "b".repeat(64),
          branchName: "feature/world-partition",
          revision: "c".repeat(64),
          revisionNumber: 42,
          revisionStaged: "0".repeat(64),
          revisionMerged: "0".repeat(64),
          revisionLocal: "c".repeat(64),
          revisionLocalNumber: 42,
          revisionRemote: "d".repeat(64),
          revisionRemoteNumber: 40,
          isLocalAhead: 1,
          isRemoteAhead: 0,
          remoteAvailable: 1,
          remoteAuthorized: 1,
          remoteBranchExist: 1,
          remoteUnauthenticated: 0,
        },
      },
      {
        tagName: "repositoryStatusFile",
        data: {
          path: "Content/Maps/Main.umap",
          size: 1024,
          action: "modify",
          type: "file",
          flagStaged: 0,
          flagMerged: 0,
          flagConflicted: 0,
        },
      },
      {
        tagName: "repositoryStatusSummary",
        data: { adds: 0, deletes: 0, modifies: 1, moves: 0, copies: 0 },
      },
      { tagName: "complete", data: { status: 0 } },
    );

    const events = parseLoreEvents(stdout);
    assert.equal(parseLoreCompleteError(events), null);
    const status = parseLoreStatus(events);
    assert.equal(status.revision?.branchName, "feature/world-partition");
    assert.equal(status.revision?.revision, "c".repeat(64));
    assert.equal(status.revision?.revisionStaged, null);
    assert.equal(status.revision?.isLocalAhead, true);
    assert.equal(status.revision?.isRemoteAhead, false);
    assert.equal(status.files.length, 1);
    assert.equal(status.files[0]?.path, "Content/Maps/Main.umap");
    assert.equal(status.summary.modifies, 1);
  });

  it("parses branches, branch info, commits, instances, diffs, history, locks, and config.toml", () => {
    const branchEvents = parseLoreEvents(
      ndjson(
        { tagName: "branchListEntry", data: { name: "main", location: "local", isCurrent: true } },
        { tagName: "branchListEntry", data: { name: "dev", location: "remote", isCurrent: false } },
      ),
    );
    const branches = parseLoreBranches(branchEvents);
    assert.equal(branches.length, 2);
    assert.equal(branches[0]?.isCurrent, true);
    assert.equal(branches[1]?.location, "remote");

    const info = parseLoreBranchInfo(
      parseLoreEvents(
        ndjson({
          tagName: "branchInfo",
          data: { name: "feature", parent: "main", latest: "1".repeat(64), archived: 0 },
        }),
      ),
    );
    assert.equal(info?.parent, "main");
    assert.equal(info?.archived, false);

    const commitEv = parseLoreCommitResult(
      parseLoreEvents(
        ndjson({
          tagName: "revisionCommitRevision",
          data: { revision: "e".repeat(64), revisionNumber: 7 },
        }),
      ),
    );
    assert.equal(commitEv?.revision, "e".repeat(64));

    const instances = parseLoreInstances(
      parseLoreEvents(
        ndjson({
          tagName: "repositoryInstance",
          data: { instanceId: "inst-1", path: "/work/inst-1", branchName: "main", stale: 0 },
        }),
      ),
    );
    assert.equal(instances[0]?.path, "/work/inst-1");

    const diffs = parseLoreFileDiffs(
      parseLoreEvents(
        ndjson({
          tagName: "fileDiff",
          data: {
            path: "src/app.ts",
            action: "modify",
            patch: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n-old\n+new\n+added\n",
          },
        }),
      ),
    );
    assert.equal(diffs[0]?.insertions, 2);
    assert.equal(diffs[0]?.deletions, 1);

    const history = parseLoreHistory(
      parseLoreEvents(
        ndjson(
          { tagName: "revisionHistoryEntry", data: { signature: "f".repeat(64), number: 3 } },
          {
            tagName: "metadata",
            data: { key: "message", value: { data: "Initial import\n\nBody text" } },
          },
          { tagName: "metadata", data: { key: "author", value: { data: "Alice" } } },
        ),
      ),
    );
    assert.equal(history[0]?.subject, "Initial import");
    assert.equal(history[0]?.body, "Body text");
    assert.equal(history[0]?.authorName, "Alice");

    const locks = parseLoreLocks(
      parseLoreEvents(
        ndjson({
          tagName: "lockStatus",
          data: { path: "Content/Hero.uasset", owner: "alice", branch: "main" },
        }),
      ),
    );
    assert.equal(locks[0]?.path, "Content/Hero.uasset");
    assert.equal(locks[0]?.owner, "alice");

    const remotes = parseLoreConfigRemotes(`
# Lore repo config
[remote]
url = "https://lore.example.com/studio/game"
`);
    assert.deepEqual(remotes, [{ name: "origin", url: "https://lore.example.com/studio/game" }]);
  });
});

describe("LoreVcsDriver", () => {
  it.effect(
    "detects .lore repositories, reads status/branches/commits, locks, and checkpoints",
    () =>
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-lore-driver-")),
        );
        const repoDir = NodePath.join(tempRoot, "game-project");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(repoDir, ".lore"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(repoDir, ".lore", "config.toml"),
            '[remote]\nurl = "https://lore.epic.local/studio/game"\n',
          );
          await NodeFSP.writeFile(NodePath.join(repoDir, ".loreignore"), "Intermediate/\n*.tmp\n");
          await NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "hello lore\n");
          await NodeFSP.writeFile(NodePath.join(repoDir, "scratch.tmp"), "ignored\n");
        });

        const recordedCommands: Array<ReadonlyArray<string>> = [];
        const hostLayer = makeTestHostLayer(tempRoot, (input) => {
          recordedCommands.push(input.args);
          const cmdIdx =
            input.args.indexOf("--repository") >= 0 ? input.args.indexOf("--repository") + 2 : 3;
          const sub = input.args.slice(cmdIdx);

          if (sub[0] === "status") {
            return {
              exitCode: 0 as never,
              stdout: ndjson(
                {
                  tagName: "repositoryStatusRevision",
                  data: {
                    branchName: "feature/lighting",
                    revision: "a".repeat(64),
                    revisionLocalNumber: 12,
                    revisionRemoteNumber: 10,
                    isLocalAhead: 1,
                    isRemoteAhead: 0,
                    remoteAvailable: 1,
                    remoteBranchExist: 1,
                  },
                },
                {
                  tagName: "repositoryStatusFile",
                  data: { path: "README.md", action: "modify", size: 11 },
                },
                { tagName: "repositoryStatusSummary", data: { modifies: 1 } },
                { tagName: "complete", data: { status: 0 } },
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }

          if (sub[0] === "diff") {
            return {
              exitCode: 0 as never,
              stdout: ndjson(
                {
                  tagName: "fileDiff",
                  data: {
                    path: "README.md",
                    action: "modify",
                    patch: "--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+hello lore\n",
                  },
                },
                { tagName: "complete", data: { status: 0 } },
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }

          if (sub[0] === "branch" && sub[1] === "list") {
            return {
              exitCode: 0 as never,
              stdout: ndjson(
                {
                  tagName: "branchListEntry",
                  data: { name: "main", location: "local", isCurrent: false },
                },
                {
                  tagName: "branchListEntry",
                  data: { name: "feature/lighting", location: "local", isCurrent: true },
                },
                { tagName: "complete", data: { status: 0 } },
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }

          if (sub[0] === "branch" && sub[1] === "info") {
            return {
              exitCode: 0 as never,
              stdout: ndjson(
                { tagName: "branchInfo", data: { name: "feature/lighting", parent: "main" } },
                { tagName: "complete", data: { status: 0 } },
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }

          if (sub[0] === "commit") {
            return {
              exitCode: 0 as never,
              stdout: ndjson(
                {
                  tagName: "revisionCommitRevision",
                  data: { revision: "9".repeat(64), revisionNumber: 13 },
                },
                { tagName: "complete", data: { status: 0 } },
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }

          if (sub[0] === "lock" && sub[1] === "status") {
            return {
              exitCode: 0 as never,
              stdout: ndjson(
                {
                  tagName: "lockStatus",
                  data: { path: "Content/Level.umap", owner: "dev", branch: "feature/lighting" },
                },
                { tagName: "complete", data: { status: 0 } },
              ),
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }

          return {
            exitCode: 0 as never,
            stdout: ndjson({ tagName: "complete", data: { status: 0 } }),
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        });

        const driver = yield* makeLoreVcsDriver().pipe(Effect.provide(hostLayer));

        const identity = yield* driver.detectRepository(repoDir);
        assert.equal(identity?.kind, "lore");
        assert.equal(identity?.rootPath, repoDir);

        const remotes = yield* driver.listRemotes(repoDir);
        assert.equal(remotes.remotes[0]?.url, "https://lore.epic.local/studio/game");

        const workspaceFiles = yield* driver.listWorkspaceFiles(repoDir);
        assert.include(workspaceFiles.paths, "README.md");
        assert.notInclude(workspaceFiles.paths, "scratch.tmp");

        const status = yield* driver.status({ cwd: repoDir });
        assert.equal(status.isRepo, true);
        assert.equal(status.vcsKind, "lore");
        assert.equal(status.capabilities?.supportsChangeRequests, false);
        assert.equal(status.capabilities?.supportsFileLocks, true);
        assert.equal(status.refName, "feature/lighting");
        assert.equal(status.aheadCount, 2);
        assert.equal(status.workingTree.insertions, 1);
        assert.equal(status.workingTree.deletions, 1);

        const refs = yield* driver.listRefs({ cwd: repoDir, refKind: "local" });
        assert.equal(refs.vcsKind, "lore");
        assert.equal(refs.refs.length, 2);

        const commitRes = yield* driver.commit!(repoDir, "Add lighting pass", "Details here");
        assert.equal(commitRes.commitSha, "9".repeat(64));

        const locks = yield* driver.locks!.status({ cwd: repoDir });
        assert.equal(locks[0]?.path, "Content/Level.umap");

        // Checkpoints work via FilesystemCheckpointOps without any Git dependency
        yield* driver.checkpoints!.captureCheckpoint({
          cwd: repoDir,
          checkpointRef: "refs/t3/orchestration-v2/checkpoints/thread-1/turn/0" as never,
        });
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(repoDir, "README.md"), "modified\n"),
        );
        yield* driver.checkpoints!.captureCheckpoint({
          cwd: repoDir,
          checkpointRef: "refs/t3/orchestration-v2/checkpoints/thread-1/turn/1" as never,
        });
        const diff = yield* driver.checkpoints!.diffCheckpoints({
          cwd: repoDir,
          fromCheckpointRef: "refs/t3/orchestration-v2/checkpoints/thread-1/turn/0" as never,
          toCheckpointRef: "refs/t3/orchestration-v2/checkpoints/thread-1/turn/1" as never,
          ignoreWhitespace: false,
        });
        assert.include(diff, "-hello lore");
        assert.include(diff, "+modified");

        assert.isTrue(recordedCommands.some((args) => args.includes("stage")));
        assert.isTrue(recordedCommands.some((args) => args.includes("commit")));

        yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
      }),
  );
});
