// oxlint-disable effecttsgo/node-builtin-import -- test fixtures write directly to temporary directories
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  defaultUnsupportedVcsCapabilities,
  defineVcsPluginDefinition,
  resolveVcsPluginEnabled,
} from "../shared/definition.ts";
import { makeFilesystemCheckpointOps } from "./FilesystemCheckpointOps.ts";
import { isPathIgnored, parseIgnoreFile } from "./ignoreMatcher.ts";
import { defineSimpleVcsPlugin, validateVcsPlugin } from "./plugin.ts";

describe("vcs-core", () => {
  describe("ignoreMatcher", () => {
    it("matches anchored, unanchored, directory, and negated rules", () => {
      const rules = parseIgnoreFile(
        ["# comment", "*.log", "Saved/", "/Intermediate/", "!important.log"].join("\n"),
      );
      assert.isTrue(isPathIgnored("debug.log", false, rules));
      assert.isTrue(isPathIgnored("nested/error.log", false, rules));
      assert.isFalse(isPathIgnored("important.log", false, rules));
      assert.isTrue(isPathIgnored("Saved", true, rules));
      assert.isTrue(isPathIgnored("Saved/auto.sav", false, rules));
      assert.isTrue(isPathIgnored("Intermediate/build.obj", false, rules));
      assert.isFalse(isPathIgnored("src/Intermediate/keep.ts", false, rules));
    });
  });

  describe("plugin definition & validator", () => {
    it("resolves plugin enabled state with override precedence", () => {
      const def = defineVcsPluginDefinition({
        kind: "git",
        label: "Git",
        description: "Git plugin",
        defaultEnabled: false,
        installHint: "Install git",
        metadataDirNames: [".git"],
        ignoreFileNames: [".gitignore"],
        capabilities: defaultUnsupportedVcsCapabilities("git", "Git"),
      });

      assert.isFalse(resolveVcsPluginEnabled(def, undefined));
      assert.isFalse(resolveVcsPluginEnabled(def, {}));
      assert.isTrue(resolveVcsPluginEnabled(def, { git: true }));
      assert.isFalse(
        resolveVcsPluginEnabled({ kind: "lore", defaultEnabled: true }, { lore: false }),
      );
      assert.isTrue(resolveVcsPluginEnabled({ kind: "lore", defaultEnabled: true }, {}));
    });

    it("validates a plugin created via defineSimpleVcsPlugin", () => {
      const plugin = defineSimpleVcsPlugin({
        definition: defineVcsPluginDefinition({
          kind: "custom-vcs",
          label: "Custom VCS",
          description: "Example external VCS",
          defaultEnabled: true,
          installHint: "Install custom-vcs",
          metadataDirNames: [".customvcs"],
          ignoreFileNames: [".customignore"],
          capabilities: defaultUnsupportedVcsCapabilities("custom-vcs", "Custom VCS"),
        }),
        hooks: {
          detectRepository: async () => null,
          statusDetailsLocal: async () => ({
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
          }),
        },
      });

      assert.strictEqual(validateVcsPlugin(plugin)?.kind, "custom-vcs");
      assert.strictEqual(validateVcsPlugin({ default: plugin })?.kind, "custom-vcs");
      assert.strictEqual(validateVcsPlugin({ plugin })?.kind, "custom-vcs");
      assert.isNull(validateVcsPlugin({ apiVersion: 2, kind: "bad" }));
      assert.isNull(validateVcsPlugin(null));
    });
  });

  describe("FilesystemCheckpointOps", () => {
    it.effect("captures, diffs, and restores workspace snapshots while respecting ignores", () =>
      Effect.gen(function* () {
        const tmpRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-fs-cp-")),
        );
        const repoDir = NodePath.join(tmpRoot, "repo");
        const stateDir = NodePath.join(tmpRoot, "state");
        yield* Effect.promise(() => NodeFSP.mkdir(repoDir, { recursive: true }));

        try {
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(NodePath.join(repoDir, ".loreignore"), "*.tmp\n", "utf8");
            await NodeFSP.writeFile(NodePath.join(repoDir, "hello.txt"), "v1\n", "utf8");
            await NodeFSP.writeFile(NodePath.join(repoDir, "ignored.tmp"), "skip\n", "utf8");
          });

          const checkpoints = makeFilesystemCheckpointOps({
            stateDir,
            metadataDirNames: [".lore"],
            ignoreFileNames: [".loreignore"],
          });

          const ref0 = "refs/t3/orchestration-v2/checkpoints/t1/0" as CheckpointRef;
          const ref1 = "refs/t3/orchestration-v2/checkpoints/t1/1" as CheckpointRef;

          const initial = yield* checkpoints.captureCheckpoint({
            cwd: repoDir,
            checkpointRef: ref0,
          });
          assert.isNull(initial);
          assert.isTrue(yield* checkpoints.hasCheckpointRef({ cwd: repoDir, checkpointRef: ref0 }));

          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(NodePath.join(repoDir, "hello.txt"), "v1\nv2\n", "utf8");
            await NodeFSP.writeFile(NodePath.join(repoDir, "added.txt"), "new file\n", "utf8");
          });

          const range = yield* checkpoints.captureCheckpoint({
            cwd: repoDir,
            checkpointRef: ref1,
            previousCheckpointRef: ref0,
          });
          assert.isNotNull(range);
          assert.isFalse(range!.unchanged);

          const patch = yield* checkpoints.diffCheckpoints({
            cwd: repoDir,
            fromCheckpointRef: ref0,
            toCheckpointRef: ref1,
            ignoreWhitespace: false,
            format: "patch",
          });
          assert.include(patch, "hello.txt");
          assert.include(patch, "+v2");
          assert.include(patch, "added.txt");
          assert.notInclude(patch, "ignored.tmp");

          const numstat = yield* checkpoints.diffCheckpoints({
            cwd: repoDir,
            fromCheckpointRef: ref0,
            toCheckpointRef: ref1,
            ignoreWhitespace: false,
            format: "numstat",
          });
          assert.include(numstat, "1\t0\thello.txt");
          assert.include(numstat, "1\t0\tadded.txt");

          const restored = yield* checkpoints.restoreCheckpoint({
            cwd: repoDir,
            checkpointRef: ref0,
          });
          assert.isTrue(restored);
          const restoredHello = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(repoDir, "hello.txt"), "utf8"),
          );
          assert.strictEqual(restoredHello, "v1\n");
          const addedExists = yield* Effect.promise(() =>
            NodeFSP.access(NodePath.join(repoDir, "added.txt"))
              .then(() => true)
              .catch(() => false),
          );
          assert.isFalse(addedExists);
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tmpRoot, { recursive: true, force: true }));
        }
      }),
    );
  });
});
