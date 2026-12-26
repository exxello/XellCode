import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import type * as Atom from "effect/reactivity/Atom";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  addProjectToMachine,
  linkExistingProjectToMachine,
  withDecodedBom,
} from "./addProjectToMachine";

const { clonesAtom, startReply, startHandled, executeAtomQuery, runAtomCommand } = vi.hoisted(
  () => ({
    clonesAtom: { current: null as Atom.Writable<ReadonlyArray<ProjectCloneSnapshot>> | null },
    startReply: { projectId: "" },
    startHandled: { resolve: () => {} },
    executeAtomQuery: vi.fn(),
    runAtomCommand: vi.fn(),
  }),
);

vi.mock("@t3tools/client-runtime/state/runtime", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  runAtomCommand.mockImplementation(async () =>
    AsyncResult.success({ projectId: startReply.projectId, cwd: "/work/repo" }),
  );
  return {
    executeAtomQuery,
    squashAtomCommandFailure: vi.fn((failure: { readonly cause?: unknown }) => failure?.cause),
    runAtomCommand,
  };
});
vi.mock("../state/projectClones", async () => {
  const { Atom } = await import("effect/reactivity");
  clonesAtom.current = Atom.make<ReadonlyArray<ProjectCloneSnapshot>>([]);
  return { environmentProjectClonesAtom: () => clonesAtom.current };
});
vi.mock("../state/sourceControl", () => ({
  sourceControlEnvironment: { startProjectClone: "startProjectClone" },
}));
vi.mock("../state/projects", () => ({
  projectEnvironment: {
    create: "project.create",
    readFile: (input: unknown) => input,
    writeFile: "project.writeFile",
  },
}));
vi.mock("../components/sourceControlAppAccessToast", () => ({
  suggestAppAccessForRemote: vi.fn(() => startHandled.resolve()),
}));

beforeEach(() => {
  executeAtomQuery.mockReset();
  runAtomCommand.mockReset();
});

describe("withDecodedBom", () => {
  it.each([
    ["restores a BOM the read decoded away", "FOO=bar\n", 11, "\uFEFFFOO=bar\n"],
    ["leaves text without a BOM alone", "FOO=bar\n", 8, "FOO=bar\n"],
    ["counts multi-byte characters as bytes", "KEY=é€\n", 10, "KEY=é€\n"],
  ])("%s", (_name, contents, byteLength, expected) => {
    expect(withDecodedBom({ contents, byteLength })).toBe(expected);
  });
});

describe("addProjectToMachine", () => {
  it("waits for the new clone when the start reply beats the list for a reused project", async () => {
    const { AsyncResult } = await import("effect/reactivity");
    const reusedId = ProjectId.make("project-reused");
    startReply.projectId = reusedId;
    runAtomCommand.mockResolvedValueOnce(
      AsyncResult.success({ projectId: reusedId, cwd: "/work/repo" }),
    );
    const snapshot = (
      phase: ProjectCloneSnapshot["phase"],
      startedAt: string,
      sequence: number,
    ): ProjectCloneSnapshot => ({
      projectId: reusedId,
      remoteUrl: "https://github.com/acme/repo.git",
      destinationPath: "/work/repo",
      repository: null,
      phase,
      stage: "connecting",
      percent: null,
      detail: null,
      error: phase === "failed" ? "Authentication failed" : null,
      startedAt,
      endedAt: null,
      sequence,
    });
    const atom = clonesAtom.current!;
    appAtomRegistry.set(atom, [snapshot("failed", "2026-12-09T10:00:00.000Z", 7)]);
    const handled = new Promise<void>((resolve) => {
      startHandled.resolve = resolve;
    });

    const added = addProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("source"), cwd: "/src/repo" },
        subdirectory: "",
        target: { environmentId: EnvironmentId.make("target"), label: "Target" },
        projectId: ProjectId.make("project-requested"),
        title: "repo",
        remoteUrl: "https://github.com/acme/repo.git",
        destinationPath: "/work/repo",
        files: [],
      },
      { waitUntilReady: true },
    );
    await handled;
    appAtomRegistry.set(atom, [snapshot("running", "2026-12-09T10:05:00.000Z", 8)]);
    appAtomRegistry.set(atom, [snapshot("done", "2026-12-09T10:05:00.000Z", 9)]);

    await expect(added).resolves.toBe(reusedId);
  });
});

describe("linkExistingProjectToMachine", () => {
  it("registers an existing folder without creating missing directories", async () => {
    const { AsyncResult } = await import("effect/reactivity");
    const requestedId = ProjectId.make("project-p4-pc2");
    runAtomCommand.mockResolvedValueOnce(
      AsyncResult.success({
        id: requestedId,
        workspaceRoot: "E:\\Perforce\\Game",
      }),
    );

    const linkedId = await linkExistingProjectToMachine({
      source: { environmentId: EnvironmentId.make("pc-1"), cwd: "D:\\Perforce\\Game" },
      target: { environmentId: EnvironmentId.make("pc-2"), label: "Build PC" },
      projectId: requestedId,
      title: "Game",
      workspaceRoot: "E:\\Perforce\\Game",
      files: [],
    });

    expect(linkedId).toBe(requestedId);
    expect(runAtomCommand).toHaveBeenCalledWith(
      appAtomRegistry,
      "project.create",
      {
        environmentId: EnvironmentId.make("pc-2"),
        input: {
          projectId: requestedId,
          title: "Game",
          workspaceRoot: "E:\\Perforce\\Game",
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      },
      { label: "Add project to machine", reportFailure: false },
    );
  });

  it("reuses an existing target project and copies selected ignored files directly into it", async () => {
    const { AsyncResult } = await import("effect/reactivity");
    const existingId = ProjectId.make("existing-pc2");
    executeAtomQuery.mockResolvedValueOnce(
      AsyncResult.success({ contents: "SECRET=1\n", byteLength: 9, truncated: false }),
    );
    runAtomCommand.mockResolvedValueOnce(AsyncResult.success({ relativePath: ".env" }));

    const linkedId = await linkExistingProjectToMachine(
      {
        source: { environmentId: EnvironmentId.make("pc-1"), cwd: "/src/game" },
        target: { environmentId: EnvironmentId.make("pc-2"), label: "Build PC" },
        projectId: ProjectId.make("unused-id"),
        title: "Game",
        workspaceRoot: "/mnt/game",
        files: [".env"],
        existingProject: { id: existingId, workspaceRoot: "/mnt/game" },
      },
      { waitUntilReady: true },
    );

    expect(linkedId).toBe(existingId);
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
    expect(runAtomCommand).toHaveBeenCalledWith(
      appAtomRegistry,
      "project.writeFile",
      {
        environmentId: EnvironmentId.make("pc-2"),
        input: {
          cwd: "/mnt/game",
          relativePath: ".env",
          contents: "SECRET=1\n",
        },
      },
      { label: "Copy file to machine", reportFailure: false },
    );
  });
});
