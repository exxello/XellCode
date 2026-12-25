// oxlint-disable effecttsgo/node-builtin-import -- test fixtures create temp directories and .p4config markers directly
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VcsHost from "@t3tools/vcs-core/server/VcsHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildPerforceCanonicalIdentity,
  isPathWithinClientRoot,
  normalizePerforceServerAddress,
  parseP4Changes,
  parseP4Info,
  parseP4Opened,
  parseP4Streams,
  parseP4UnifiedDiff,
  parseP4Ztag,
} from "./p4Ztag.ts";
import { makePerforceVcsDriver } from "./PerforceVcsDriver.ts";

function makeStubHostLayer(
  stateDir: string,
  handler: (input: VcsHost.VcsProcessRunInput) => {
    readonly exitCode?: number;
    readonly stdout?: string;
    readonly stderr?: string;
  },
  env: NodeJS.ProcessEnv = {},
) {
  const calls: Array<{
    readonly command: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string;
  }> = [];

  const layer = Layer.succeed(VcsHost.VcsHost, {
    process: {
      run: (input) => {
        calls.push({
          command: input.command,
          cwd: input.cwd,
          args: input.args,
          ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        });
        const res = handler(input);
        return Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(res.exitCode ?? 0),
          stdout: res.stdout ?? "",
          stderr: res.stderr ?? "",
          stdoutTruncated: false,
          stderrTruncated: false,
        });
      },
    },
    config: {
      cwd: stateDir,
      baseDir: stateDir,
      stateDir,
      secretsDir: NodePath.join(stateDir, "secrets"),
      worktreesDir: NodePath.join(stateDir, "worktrees"),
      worktreeCheckoutCacheDir: NodePath.join(stateDir, "cache"),
    },
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
    },
    isServerInternalPath: () => Effect.succeed(false),
    resolveWorktreesDirectory: () => NodePath.join(stateDir, "worktrees"),
    recordCommandMetric: (_op, eff) => eff,
    fileSystem: undefined as never,
    path: undefined as never,
    platform: HostProcess.Platform.defaultValue(),
    homeDirectory: stateDir,
    env,
  });

  return { layer, calls };
}

describe("p4Ztag parsers and cross-PC canonical identity", () => {
  it("parses multi-record -ztag output including multiline descriptions", () => {
    const raw = [
      "... change 4210",
      "... time 1735000000",
      "... user alice",
      "... client alice-pc1",
      "... status submitted",
      "... desc Fix shader cache",
      "Second line of description",
      "",
      "... change 4209",
      "... time 1734990000",
      "... user bob",
      "... client bob-pc2",
      "... status submitted",
      "... desc Initial import",
      "",
    ].join("\n");
    expect(parseP4Ztag(raw)).toHaveLength(2);
    const changes = parseP4Changes(raw);
    expect(changes[0]).toMatchObject({
      change: "4210",
      user: "alice",
      desc: "Fix shader cache\nSecond line of description",
    });
    expect(changes[1]?.change).toBe("4209");
  });

  it("matches the same Perforce Streams depot across PCs at completely different local paths", () => {
    const pc1 = buildPerforceCanonicalIdentity({
      serverAddress: "ssl:P4.Studio.Local:1666",
      rootPath: "D:\\P4\\Shooter",
      stream: "//Shooter/Main",
      clientName: "pc1-shooter",
    });
    const pc2 = buildPerforceCanonicalIdentity({
      serverAddress: "tcp:p4.studio.local:1666",
      rootPath: "E:\\Work\\GameRepos\\Shooter",
      stream: "//Shooter/Dev-AI",
      clientName: "pc2-shooter-dev",
    });
    const pc3 = buildPerforceCanonicalIdentity({
      serverAddress: "p4.studio.local:1666",
      rootPath: "/Users/dev/perforce/shooter",
      stream: "//Shooter/Main",
      clientName: "mac-shooter",
    });

    expect(normalizePerforceServerAddress("ssl:P4.Studio.Local:1666")).toBe("p4.studio.local:1666");
    expect(pc1.canonicalKey).toBe("perforce/p4.studio.local:1666/shooter");
    expect(pc2.canonicalKey).toBe(pc1.canonicalKey);
    expect(pc3.canonicalKey).toBe(pc1.canonicalKey);
    expect(pc1.displayName).toBe("//Shooter");
    expect(pc1.rootPath).toBe("D:\\P4\\Shooter");
    expect(pc2.rootPath).toBe("E:\\Work\\GameRepos\\Shooter");
  });

  it("checks Windows and POSIX client roots accurately", () => {
    expect(isPathWithinClientRoot("d:\\p4\\game\\Source", "D:\\P4\\Game", false)).toBe(true);
    expect(isPathWithinClientRoot("D:\\P4\\Game2", "D:\\P4\\Game", false)).toBe(false);
    expect(isPathWithinClientRoot("/work/game/sub", "/work/game", false)).toBe(true);
    expect(isPathWithinClientRoot("/work/other", "/work/game", false)).toBe(false);
  });

  it("parses info, opened locks, streams, and unified diffs", () => {
    const info = parseP4Info(
      [
        "... userName dev",
        "... clientName dev-pc1",
        "... clientRoot /work/game",
        "... clientStream //Game/Main",
        "... serverAddress ssl:p4.local:1666",
        "... caseHandling insensitive",
      ].join("\n"),
    );
    expect(info).toEqual({
      userName: "dev",
      clientName: "dev-pc1",
      clientRoot: "/work/game",
      clientStream: "//Game/Main",
      serverAddress: "ssl:p4.local:1666",
      caseInsensitive: true,
    });

    const opened = parseP4Opened(
      [
        "... depotFile //Game/Main/Content/Hero.uasset",
        "... clientFile /work/game/Content/Hero.uasset",
        "... action edit",
        "... change default",
        "... user bob",
        "... otherLock0 bob@pc2",
      ].join("\n"),
    );
    expect(opened[0]).toMatchObject({
      depotFile: "//Game/Main/Content/Hero.uasset",
      otherLock: true,
      otherLockOwner: "bob@pc2",
    });

    const streams = parseP4Streams(
      [
        "... Stream //Game/Main",
        "... Name Main",
        "... Parent none",
        "... Type mainline",
        "",
        "... Stream //Game/Dev",
        "... Name Dev",
        "... Parent //Game/Main",
        "... Type development",
      ].join("\n"),
    );
    expect(streams).toHaveLength(2);
    expect(streams[0]).toMatchObject({ stream: "//Game/Main", type: "mainline", parent: null });

    const diffs = parseP4UnifiedDiff(
      [
        "==== //Game/Main/src/main.cpp#4 - /work/game/src/main.cpp ====",
        "@@ -1,2 +1,3 @@",
        " int main() {",
        "-  return 1;",
        "+  return 0;",
        "+  // ok",
      ].join("\n"),
    );
    expect(diffs[0]).toMatchObject({
      localPath: "/work/game/src/main.cpp",
      insertions: 2,
      deletions: 1,
    });
  });
});

describe("PerforceVcsDriver", () => {
  it.effect(
    "detects Streams workspace, lists/switches streams, shelves/unshelves handoffs, and queries locks",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-p4-driver-")),
        );
        const stateDir = NodePath.join(root, "state");
        const workspace = NodePath.join(root, "ws-game");
        yield* Effect.promise(() => NodeFSP.mkdir(workspace, { recursive: true }));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(workspace, ".p4config"),
            "P4PORT=ssl:p4.studio.local:1666\nP4USER=alice\nP4CLIENT=pc1-game\n",
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(workspace, "main.cpp"), "int x = 1;\n"),
        );

        let currentStream = "//Game/Main";
        const { layer, calls } = makeStubHostLayer(stateDir, ({ args }) => {
          if (args[0] === "-ztag" && args[1] === "info") {
            return {
              stdout: [
                "... userName alice",
                "... clientName pc1-game",
                `... clientRoot ${workspace}`,
                `... clientStream ${currentStream}`,
                "... serverAddress ssl:p4.studio.local:1666",
              ].join("\n"),
            };
          }
          if (args[0] === "-ztag" && args[1] === "streams") {
            return {
              stdout: [
                "... Stream //Game/Main",
                "... Name Main",
                "... Parent none",
                "... Type mainline",
                "",
                "... Stream //Game/Dev",
                "... Name Dev",
                "... Parent //Game/Main",
                "... Type development",
              ].join("\n"),
            };
          }
          if (args[0] === "-ztag" && args[1] === "opened" && args[2] === "-a") {
            return {
              stdout: [
                "... depotFile //Game/Main/Hero.uasset",
                `... clientFile ${NodePath.join(workspace, "Hero.uasset")}`,
                "... action edit",
                "... change default",
                "... ourLock",
              ].join("\n"),
            };
          }
          if (args[0] === "-ztag" && args[1] === "opened") {
            return {
              stdout: [
                "... depotFile //Game/Main/main.cpp",
                `... clientFile ${NodePath.join(workspace, "main.cpp")}`,
                "... action edit",
                "... change 777",
              ].join("\n"),
            };
          }
          if (args[0] === "-ztag" && args[1] === "status") {
            return { stdout: "" };
          }
          if (args[0] === "diff") {
            return {
              stdout: [
                `==== //Game/Main/main.cpp#1 - ${NodePath.join(workspace, "main.cpp")} ====`,
                "@@ -1 +1 @@",
                "-int x = 0;",
                "+int x = 1;",
              ].join("\n"),
            };
          }
          if (args[0] === "-ztag" && args[1] === "sync" && args[2] === "-n") {
            return { stdout: "... depotFile //Game/Main/other.cpp\n" };
          }
          if (args[0] === "switch") {
            currentStream =
              args[1] === "-c" ? (args[2] ?? currentStream) : (args[1] ?? currentStream);
            return { stdout: `Switched to stream ${currentStream}` };
          }
          if (args[0] === "change" && args[1] === "-i") {
            return { stdout: "Change 777 created.\n" };
          }
          if (
            args[0] === "shelve" ||
            args[0] === "unshelve" ||
            args[0] === "reconcile" ||
            args[0] === "reopen" ||
            args[0] === "lock" ||
            args[0] === "unlock"
          ) {
            return { stdout: "ok\n" };
          }
          return { stdout: "" };
        });

        const driver = yield* makePerforceVcsDriver().pipe(Effect.provide(layer));

        const detected = yield* driver.detectRepository(workspace);
        expect(detected).not.toBeNull();
        expect(detected?.kind).toBe("perforce");
        expect(detected?.rootPath).toBe(workspace);

        const identity = yield* driver.resolveRepositoryIdentity!(workspace);
        expect(identity).toMatchObject({
          canonicalKey: "perforce/p4.studio.local:1666/game",
          displayName: "//Game",
          rootPath: workspace,
        });

        const st = yield* driver.status({ cwd: workspace });
        expect(st.isRepo).toBe(true);
        expect(st.vcsKind).toBe("perforce");
        expect(st.refName).toBe("//Game/Main");
        expect(st.behindCount).toBe(1);
        expect(st.workingTree.files).toEqual([{ path: "main.cpp", insertions: 1, deletions: 1 }]);

        const refs = yield* driver.listRefs({ cwd: workspace });
        expect(refs.refs.map((r) => r.name)).toEqual(["//Game/Main", "//Game/Dev"]);
        expect(refs.refs[0]?.current).toBe(true);
        expect(refs.refs[0]?.isDefault).toBe(true);

        const packed = yield* driver.handoff!.packHandoff({
          cwd: workspace,
          handoffId: "handoff-1",
        });
        expect(packed).toMatchObject({
          vcsKind: "perforce",
          ref: "777",
          branch: "//Game/Main",
          fileCount: 1,
        });

        // Switch to //Game/Dev, then applyHandoff switches back to //Game/Main and unshelves CL 777.
        yield* driver.switchRef({ cwd: workspace, refName: "Dev" });
        expect(currentStream).toBe("//Game/Dev");

        const applied = yield* driver.handoff!.applyHandoff({
          cwd: workspace,
          handoff: packed!,
        });
        expect(applied).toEqual({ worktreePath: workspace, branch: "//Game/Main" });
        expect(
          calls.some(
            (c) => c.args[0] === "unshelve" && c.args.includes("-s") && c.args.includes("777"),
          ),
        ).toBe(true);

        const locked = yield* driver.locks!.status({ cwd: workspace });
        expect(locked).toEqual([
          {
            path: "//Game/Main/Hero.uasset",
            owner: "alice",
            branch: "//Game/Main",
            ownedByCurrentUser: true,
          },
        ]);

        yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
      }),
  );

  it.effect("spawns zero p4 processes in directories without a Perforce marker or env", () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-non-p4-")),
      );
      try {
        const { layer, calls } = makeStubHostLayer(root, () => ({ stdout: "" }), {});
        const driver = yield* makePerforceVcsDriver().pipe(Effect.provide(layer));
        const detected = yield* driver.detectRepository(root);
        expect(detected).toBeNull();
        expect(calls).toHaveLength(0);
      } finally {
        yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
      }
    }),
  );
});
