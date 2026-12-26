import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";

const clone = vi.hoisted(() => vi.fn());
const linkExisting = vi.hoisted(() => vi.fn());
const snapshots = vi.hoisted(() => vi.fn<() => ReadonlyArray<ProjectCloneSnapshot>>());
const targets = vi.hoisted(() => ({
  current: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly machine: "linux";
    readonly canClone: boolean;
    readonly canLinkExisting: boolean;
  }>,
}));
const browseEntries = vi.hoisted(() => ({
  parentPath: "/work",
  entries: [
    { name: "GameCheckout", fullPath: "/work/GameCheckout" },
    { name: "Other", fullPath: "/work/Other" },
  ],
}));

vi.mock(import("../lib/addProjectToMachine"), async (original) => ({
  ...(await original()),
  addProjectToMachine: clone,
  linkExistingProjectToMachine: linkExisting,
}));
vi.mock(import("../state/projectClones"), async (original) => ({
  ...(await original()),
  // Clones land on the target machine only.
  useEnvironmentProjectClones: (environmentId) =>
    environmentId === "environment-2" ? snapshots() : [],
}));

const project = vi.hoisted(() => {
  let value: unknown = null;
  const listeners = new Set<() => void>();
  return {
    // Each test starts from no project and no listeners left by an earlier test.
    setup: (initial: unknown) => {
      value = initial;
      listeners.clear();
    },
    get: () => value,
    set: (next: unknown) => {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock(import("../state/entities"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await original()),
    readProject: (() => project.get()) as never,
    subscribeProject: ((_ref: unknown, listener: (value: unknown) => void) =>
      project.subscribe(() => listener(project.get()))) as never,
    useProject: (() => useSyncExternalStore(project.subscribe, project.get)) as never,
    useProjects: (() => []) as never,
  };
});
vi.mock(import("../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    environments: [
      {
        environmentId: EnvironmentId.make("environment-2"),
        label: "Remote machine",
        serverConfig: {
          settings: { addProjectBaseDirectory: "/work" },
          environment: {
            platform: { os: "linux", machine: "linux" },
            capabilities: {},
          },
        },
      },
      {
        environmentId: EnvironmentId.make("environment-3"),
        label: "Source machine",
        serverConfig: {
          environment: {
            platform: { os: "linux", machine: "linux" },
            capabilities: { ignoredFileListing: true, ignoredFileSearch: true },
          },
        },
      },
    ],
  })) as never,
}));
vi.mock(import("../state/filesystem"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const browseAtom = Atom.make(AsyncResult.success(browseEntries));
  return {
    ...actual,
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      browse: () => browseAtom,
    },
    useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  };
});
vi.mock(import("../state/projects"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const actual = await original();
  const listing = Atom.make(
    AsyncResult.success({ files: [{ path: ".env", byteLength: 12 }], truncated: true }),
  );
  return {
    ...actual,
    projectEnvironment: { ...actual.projectEnvironment, listIgnoredFiles: () => listing },
  };
});
vi.mock(import("../hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => () => undefined) as never,
}));
vi.mock(import("../hooks/useAddProjectTargets"), async (original) => ({
  ...(await original()),
  useAddProjectTargets: () => targets.current,
}));
vi.mock(import("../hooks/useLogicalProjectEnvironments"), async (original) => ({
  ...(await original()),
  useLogicalProjectEnvironments: (() => []) as never,
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: (() => async () => ({ _tag: "Success" })) as never,
}));
import {
  AddProjectToMachineDialogHost,
  openAddProjectToMachine,
} from "./AddProjectToMachineDialog";

const environmentId = EnvironmentId.make("environment-1");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const PROJECT = {
  environmentId,
  id: projectRef.projectId,
  title: "Repo",
  workspaceRoot: "/repo",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/repo",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/repo.git",
    },
    displayName: "acme/repo",
  },
};
const PERFORCE_PROJECT = {
  environmentId,
  id: projectRef.projectId,
  title: "UnrealGame",
  workspaceRoot: "D:\\Perforce\\UnrealGame",
  repositoryIdentity: {
    canonicalKey: "perforce/p4.local:1666/game",
    vcsKind: "perforce",
    locator: {
      source: "git-remote" as const,
      remoteName: "perforce",
      remoteUrl: "p4://p4.local:1666/game",
    },
    displayName: "game",
  },
};

function resetFixture(
  nextProject: unknown,
  nextTargets = [
    {
      environmentId: EnvironmentId.make("environment-2"),
      label: "Remote machine",
      machine: "linux" as const,
      canClone: true,
      canLinkExisting: true,
    },
  ],
) {
  clone.mockReset();
  linkExisting.mockReset();
  project.setup(nextProject);
  targets.current = nextTargets;
}

describe("AddProjectToMachineDialog", () => {
  it("keeps the move waiting in the clone dialog until project setup finishes", async () => {
    resetFixture(PROJECT);
    const ready = Promise.withResolvers<ProjectId>();
    clone.mockImplementationOnce(() => ready.promise);
    const onReady = vi.fn();
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using _screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId, onReady }));
    await page.getByRole("textbox", { name: /^Folder on/ }).fill("/checkout");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(onReady).not.toHaveBeenCalled();
    const projectId = ProjectId.make("cloned-project");
    await act(() => ready.resolve(projectId));
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(onReady).toHaveBeenCalledWith(scopeProjectRef(targetEnvironmentId, projectId));
  });

  it("links an existing Perforce checkout via folder browsing without showing Git clone controls", async () => {
    resetFixture(PERFORCE_PROJECT, [
      {
        environmentId: EnvironmentId.make("environment-2"),
        label: "Remote machine",
        machine: "linux",
        canClone: false,
        canLinkExisting: true,
      },
    ]);
    const linkedProjectId = ProjectId.make("linked-p4-project");
    linkExisting.mockResolvedValueOnce(linkedProjectId);
    const onReady = vi.fn();
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using _screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId, onReady }));
    await expect.element(page.getByText("git clone")).not.toBeInTheDocument();
    await expect.element(page.getByText("Clone over")).not.toBeInTheDocument();
    await expect.element(page.getByText("existing folder")).toBeInTheDocument();

    await page.getByRole("button", { name: "GameCheckout" }).click();
    await expect
      .element(page.getByRole("textbox", { name: /^Folder on/ }))
      .toHaveValue("/work/GameCheckout/");

    await page.getByRole("button", { name: "Add on Remote machine" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(clone).not.toHaveBeenCalled();
    expect(linkExisting).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { environmentId: targetEnvironmentId, label: "Remote machine" },
        workspaceRoot: "/work/GameCheckout",
        title: "UnrealGame",
        files: [],
      }),
      { waitUntilReady: true },
    );
    expect(onReady).toHaveBeenCalledWith(scopeProjectRef(targetEnvironmentId, linkedProjectId));
  });

  it("lets Git projects switch from Clone with Git to Use existing folder", async () => {
    resetFixture(PROJECT);
    const linkedProjectId = ProjectId.make("linked-git-project");
    linkExisting.mockResolvedValueOnce(linkedProjectId);
    const targetEnvironmentId = EnvironmentId.make("environment-2");
    await using _screen = await render(<AddProjectToMachineDialogHost />);

    await act(() => openAddProjectToMachine({ projectRef, targetEnvironmentId }));
    await expect.element(page.getByText("Clone over")).toBeInTheDocument();
    await page.getByRole("button", { name: "Use existing folder" }).click();

    await expect.element(page.getByText("Clone over")).not.toBeInTheDocument();
    await page.getByRole("button", { name: "GameCheckout" }).click();
    await page.getByRole("button", { name: "Add on Remote machine" }).click();

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(clone).not.toHaveBeenCalled();
    expect(linkExisting).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceRoot: "/work/GameCheckout",
        files: [],
      }),
      undefined,
    );
  });
});
