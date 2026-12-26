import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useParams } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  type AddProjectToMachineMode,
  findExistingAddProject,
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryPath,
  projectSubdirectory,
  resolveAddProjectPath,
  resolveAddProjectToMachineMode,
} from "@t3tools/client-runtime/operations/projects";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import {
  ensureBrowseDirectoryPath,
  getBrowseParentPath,
} from "@t3tools/client-runtime/state/projects";
import { resolvePastedPath } from "@t3tools/shared/path";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ProjectIgnoredFile } from "@t3tools/contracts/project";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  type CloneProtocol,
  cloneUrlForProtocol,
  cloneUrlProtocol,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import { ArrowRightIcon, FolderIcon } from "lucide-react";
import { useId, useState } from "react";
import { useMessages, T, useGT, Var, plural, part } from "gt-react";
import { create } from "zustand";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { useAddProjectTargets } from "../hooks/useAddProjectTargets";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useLogicalProjectEnvironments } from "../hooks/useLogicalProjectEnvironments";
import {
  COPIED_FILES_MAX_COUNT,
  COPYABLE_FILE_MAX_BYTES,
  addProjectToMachine,
  isDefaultCopiedFile,
  linkExistingProjectToMachine,
} from "../lib/addProjectToMachine";
import { formatBytes } from "../lib/formatBytes";
import { seedDraftModelSelection } from "../lib/seedDraftModelSelection";
import { isWindowsPlatform, newProjectId } from "../lib/utils";
import { readProject, subscribeProject, useProject, useProjects } from "../state/entities";
import { useEnvironments } from "../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../state/filesystem";
import { holdProjectCloneToasts, silenceProjectCloneToasts } from "../state/projectClones";
import { projectEnvironment } from "../state/projects";
import { useDebouncedValue } from "../state/queries";
import { useEnvironmentQuery } from "../state/query";
import { getEnvironmentBrowsePlatform } from "./CommandPalette.logic";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { MiddleTruncate } from "./ui/middle-truncate";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";
import { Toggle, ToggleGroup } from "./ui/toggle-group";
import { textDirection } from "~/textDirection";

const EXISTING_FOLDER_BROWSE_LIMIT = 50;
const EMPTY_FILE_SELECTION: ReadonlyMap<string, ProjectIgnoredFile> = new Map();

interface AddProjectToMachineRequest {
  readonly projectRef: ScopedProjectRef;
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly onReady?: (target: ScopedProjectRef) => void;
}

const useRequest = create<{ request: AddProjectToMachineRequest | null; session: number }>(() => ({
  request: null,
  session: 0,
}));

let endRequestWithProject: (() => void) | null = null;

/** Opens the dialog that adds a project onto another connected machine (existing folder or Git clone). */
export function openAddProjectToMachine(request: AddProjectToMachineRequest) {
  if (readProject(request.projectRef) === null) return;
  endRequestWithProject?.();
  // The request ends when its project goes away, so a project that comes back
  // later cannot reopen a dialog nobody asked for.
  endRequestWithProject = subscribeProject(request.projectRef, (project) => {
    if (project === null) close();
  });
  useRequest.setState((state) => ({ request, session: state.session + 1 }));
}

function close() {
  endRequestWithProject?.();
  endRequestWithProject = null;
  useRequest.setState({ request: null });
}

export function AddProjectToMachineDialogHost() {
  const request = useRequest((state) => state.request);
  const session = useRequest((state) => state.session);
  return request ? <AddProjectToMachineDialog key={session} request={request} /> : null;
}

function AddProjectToMachineDialog({ request }: { request: AddProjectToMachineRequest }) {
  const m = useMessages();
  const gt = useGT();
  const id = useId();
  const project = useProject(request.projectRef);
  const allProjects = useProjects();
  const handleNewThread = useNewThreadHandler();
  const { draftId: routeDraftId } = useParams({ strict: false });
  const { environments } = useEnvironments();
  const logicalEnvironments = useLogicalProjectEnvironments(project, false);
  const availableTargets = useAddProjectTargets(project, logicalEnvironments);
  const targets = request.onReady
    ? availableTargets.filter((target) => target.environmentId === request.targetEnvironmentId)
    : availableTargets;
  const [targetId, setTargetId] = useState(request.targetEnvironmentId);
  const defaultTarget =
    targets.toSorted(
      (a, b) => a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId),
    )[0] ?? null;
  const target = targets.find((t) => t.environmentId === targetId) ?? defaultTarget;
  const source = environments.find((env) => env.environmentId === request.projectRef.environmentId);

  const [preferredMode, setPreferredMode] = useState<AddProjectToMachineMode | null>(null);
  const { mode, canSwitchMode } = resolveAddProjectToMachineMode({
    canClone: target?.canClone ?? false,
    canLinkExisting: target?.canLinkExisting ?? false,
    preferredMode,
  });
  const isCloneMode = mode === "clone";
  const isExistingMode = mode === "existing";

  // An environment on an older version reports the remote URL as configured, login included.
  const sourceUrl = withoutRemoteUrlCredentials(
    project?.repositoryIdentity?.origin?.remoteUrl ??
      project?.repositoryIdentity?.locator.remoteUrl ??
      "",
  );
  const [protocol, setProtocol] = useState<CloneProtocol | null>(() => cloneUrlProtocol(sourceUrl));
  const sshUrl = cloneUrlForProtocol(sourceUrl, "ssh");
  const httpsUrl = cloneUrlForProtocol(sourceUrl, "https");
  const remoteUrl =
    (protocol === "ssh" ? sshUrl : protocol === "https" ? httpsUrl : null) ?? sourceUrl;

  const targetEnvironment = environments.find((env) => env.environmentId === target?.environmentId);
  const targetPlatform = getEnvironmentBrowsePlatform(
    targetEnvironment?.serverConfig?.environment.platform.os,
  );
  const targetBaseQuery = getAddProjectInitialQuery(
    targetEnvironment?.serverConfig?.settings.addProjectBaseDirectory,
  );
  const defaultPath = isCloneMode
    ? getCloneDestinationPath(
        targetBaseQuery,
        getCloneDirectoryPath(
          sourceUrl,
          targetEnvironment?.serverConfig?.settings.ghqCloneLayout === true,
        ),
      )
    : targetBaseQuery;
  const [pathOverride, setPathOverride] = useState<string | null>(null);
  const destinationPath = pathOverride ?? defaultPath;

  const browseAccess = useFilesystemReadAccess(
    isExistingMode ? (target?.environmentId ?? null) : null,
    m,
  );
  const browsePath = getFilesystemBrowsePath(
    destinationPath,
    targetPlatform,
    isExistingMode && browseAccess.canReadFiles,
  );
  const browseQuery = useEnvironmentQuery(
    isExistingMode && browsePath.isBrowsing && browsePath.directoryPath.length > 0 && target
      ? filesystemEnvironment.browse({
          environmentId: target.environmentId,
          input: { partialPath: browsePath.directoryPath },
        })
      : null,
  );
  const { visibleEntries: visibleBrowseEntries } = filterFilesystemBrowseEntries(
    browseQuery.data?.entries ?? [],
    browsePath.filterQuery,
  );
  const browseParentPath = browsePath.canBrowseUp
    ? browsePath.parentPath
    : browseQuery.data?.parentPath
      ? getBrowseParentPath(browseQuery.data.parentPath)
      : null;
  const hiddenBrowseCount = Math.max(0, visibleBrowseEntries.length - EXISTING_FOLDER_BROWSE_LIMIT);

  const capabilities = source?.serverConfig?.environment.capabilities;
  const isKnownNonGitVcs =
    project?.repositoryIdentity?.vcsKind !== undefined &&
    project.repositoryIdentity.vcsKind !== "git";
  const canListFiles =
    capabilities?.ignoredFileListing === true && (isCloneMode || !isKnownNonGitVcs);
  const canSearchFiles = canListFiles && capabilities?.ignoredFileSearch === true;
  const allIgnoredFiles = useEnvironmentQuery(
    project && canListFiles
      ? projectEnvironment.listIgnoredFiles({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot },
        })
      : null,
  );
  const [fileQuery, setFileQuery] = useState("");
  const sentFileQuery = useDebouncedValue(fileQuery.trim(), 120);
  const searching = canSearchFiles && sentFileQuery.length > 0;
  const searchedFiles = useEnvironmentQuery(
    project && searching
      ? projectEnvironment.listIgnoredFiles({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, query: sentFileQuery },
        })
      : null,
  );
  const ignoredFiles = searching ? searchedFiles : allIgnoredFiles;
  const files = ignoredFiles.data?.files ?? [];
  // Keyed by path with the file kept, so picks made under one search survive the next.
  const [selected, setSelected] = useState<ReadonlyMap<string, ProjectIgnoredFile> | null>(null);
  // Existing checkouts keep their own local files unless the user explicitly checks copies.
  const selectedFiles =
    selected ??
    (isCloneMode ? defaultSelection(allIgnoredFiles.data?.files ?? []) : EMPTY_FILE_SELECTION);
  const copyable = files.filter((file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES);
  const allCopyableSelected = copyable.every((file) => selectedFiles.has(file.path));
  const atSelectionLimit = selectedFiles.size >= COPIED_FILES_MAX_COUNT;
  const selectedBytes = [...selectedFiles.values()].reduce(
    (total, file) => total + file.byteLength,
    0,
  );
  const showIgnoredFilesSection =
    canListFiles &&
    (isCloneMode ||
      searching ||
      (allIgnoredFiles.data !== null && allIgnoredFiles.data.files.length > 0));

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The project or every target can vanish while the dialog is open. In clone mode,
  // submitting before the file list loads would silently skip the default .env copies.
  const unavailable =
    project === null ||
    target === null ||
    mode === null ||
    (isCloneMode &&
      canListFiles &&
      allIgnoredFiles.data === null &&
      allIgnoredFiles.error === null);
  const toggleFile = (file: ProjectIgnoredFile, checked: boolean) => {
    const next = new Map(selectedFiles);
    if (!checked) next.delete(file.path);
    else if (!atSelectionLimit) next.set(file.path, file);
    setSelected(next);
  };
  const toggleShownFiles = () => {
    const next = new Map(selectedFiles);
    for (const file of copyable) {
      if (allCopyableSelected) next.delete(file.path);
      else if (next.size < COPIED_FILES_MAX_COUNT) next.set(file.path, file);
    }
    setSelected(next);
  };

  // Lands the user on the new machine right away; a draft open on the source
  // project moves over with whatever was typed in it.
  const openAddedProject = (targetRef: ScopedProjectRef) => {
    const drafts = useComposerDraftStore.getState();
    const draftId = routeDraftId as DraftId | undefined;
    const draft = draftId ? drafts.getDraftSession(draftId) : null;
    if (
      draftId &&
      draft &&
      !draft.promotedTo &&
      draft.environmentId === request.projectRef.environmentId &&
      draft.projectId === request.projectRef.projectId &&
      pastedSecretReferenceFiles(drafts.getComposerDraft(draftId)?.prompt ?? "").length === 0
    ) {
      drafts.setDraftThreadContext(draftId, {
        projectRef: targetRef,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      });
      seedDraftModelSelection(draftId, targetRef);
      return;
    }
    void handleNewThread(targetRef);
  };

  const submit = async () => {
    if (!project || !target || !mode || submitting) return;
    if (destinationPath.trim().length === 0) {
      setError(gt`Choose a folder on the other machine.`);
      return;
    }
    if (isExistingMode) {
      const resolved = resolveAddProjectPath(
        { rawPath: destinationPath, platform: targetPlatform },
        m,
      );
      if (!resolved.ok) {
        setError(resolved.error);
        return;
      }
      setSubmitting(true);
      setError(null);
      const requestedId = newProjectId();
      const existingProject = findExistingAddProject({
        projects: allProjects,
        environmentId: target.environmentId,
        path: resolved.path,
      });
      try {
        const projectId = await linkExistingProjectToMachine(
          {
            source: { environmentId: project.environmentId, cwd: project.workspaceRoot },
            target: { environmentId: target.environmentId, label: target.label },
            projectId: requestedId,
            title: project.title,
            workspaceRoot: resolved.path,
            files: [...selectedFiles.keys()],
            existingProject,
          },
          request.onReady ? { waitUntilReady: true } : undefined,
        );
        if (useRequest.getState().request === request) {
          const targetRef = scopeProjectRef(target.environmentId, projectId);
          close();
          if (request.onReady) request.onReady(targetRef);
          else openAddedProject(targetRef);
        }
      } catch (cause) {
        setError(thrownErrorMessage(cause, m) ?? gt`Could not add the project.`);
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    setError(null);
    const requestedId = newProjectId();
    // The clone list can arrive before the start reply.
    const releaseToastHold = holdProjectCloneToasts(
      scopeProjectRef(target.environmentId, requestedId),
    );
    try {
      const projectId = await addProjectToMachine(
        {
          source: { environmentId: project.environmentId, cwd: project.workspaceRoot },
          subdirectory: projectSubdirectory(
            project.repositoryIdentity?.rootPath,
            project.workspaceRoot,
          ),
          target: { environmentId: target.environmentId, label: target.label },
          projectId: requestedId,
          title: project.title,
          remoteUrl,
          destinationPath: destinationPath.trim(),
          files: [...selectedFiles.keys()],
        },
        request.onReady ? { waitUntilReady: true } : undefined,
      );
      if (useRequest.getState().request === request) {
        const targetRef = scopeProjectRef(target.environmentId, projectId);
        close();
        if (request.onReady) request.onReady(targetRef);
        else {
          silenceProjectCloneToasts(targetRef);
          openAddedProject(targetRef);
        }
      }
    } catch (cause) {
      setError(thrownErrorMessage(cause, m) ?? gt`Could not start the clone.`);
      setSubmitting(false);
    }
    releaseToastHold();
  };

  const projectDisplayName = project?.repositoryIdentity?.displayName ?? project?.title;
  const browseRowClassName =
    "flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-start text-sm outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-xl">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add to another machine</T>
            </DialogTitle>
            <DialogDescription>
              {isCloneMode ? (
                <T>
                  Clone <Var>{projectDisplayName}</Var> and bring the local files git does not
                  track.
                </T>
              ) : (
                <T>
                  Link an existing checkout of <Var>{projectDisplayName}</Var> on another machine.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
                  <EnvironmentMachineIcon
                    kind={resolveEnvironmentMachineKind(source?.serverConfig ?? null)}
                    className="size-3.5 shrink-0"
                  />
                  <span className="truncate" dir={source ? textDirection(source.label) : undefined}>
                    {source?.label ?? gt`This machine`}
                  </span>
                </span>
                <span className="flex min-w-0 font-mono text-muted-foreground text-xs">
                  <MiddleTruncate value={project?.workspaceRoot ?? ""} />
                </span>
              </div>
              <div className="flex w-28 flex-col items-center gap-0.5 text-muted-foreground text-xs">
                {isCloneMode ? (
                  <>
                    {/* oxlint-disable-next-line t3code/no-untranslated-copy -- git command name */}
                    <span>git clone</span>
                  </>
                ) : (
                  <span>
                    <T>existing folder</T>
                  </span>
                )}
                <span className="flex w-full items-center">
                  <span className="h-px flex-1 bg-border" />
                  <ArrowRightIcon className="-ms-1 size-3.5" aria-hidden />
                </span>
                {isCloneMode || selectedFiles.size > 0 ? (
                  <span>
                    {selectedFiles.size === 0
                      ? gt`no files`
                      : gt`${plural(
                          { count: selectedFiles.size },
                          {
                            one: part`+ ${{ count: selectedFiles.size }} file`,
                            other: part`+ ${{ count: selectedFiles.size }} files`,
                          },
                        )}`}
                  </span>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                {targets.length > 1 ? (
                  <Select
                    value={target?.environmentId ?? null}
                    onValueChange={(value) => {
                      if (!value) return;
                      setTargetId(value);
                      setPathOverride(null);
                      setError(null);
                    }}
                    items={targets.map((t) => ({ value: t.environmentId, label: t.label }))}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Machine to add the project to`}>
                      {target ? (
                        <EnvironmentMachineIcon kind={target.machine} className="size-3.5" />
                      ) : null}
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {targets.map((t) => (
                        <SelectItem key={t.environmentId} value={t.environmentId}>
                          <span className="inline-flex items-center gap-1.5">
                            <EnvironmentMachineIcon kind={t.machine} className="size-3" />
                            {t.label}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <span className="flex min-w-0 items-center gap-1.5 font-medium text-sm">
                    {target ? (
                      <EnvironmentMachineIcon kind={target.machine} className="size-3.5 shrink-0" />
                    ) : null}
                    <span
                      className="truncate"
                      dir={target ? textDirection(target.label) : undefined}
                    >
                      {target?.label ?? gt`No machine available`}
                    </span>
                  </span>
                )}
                <span className="flex min-w-0 font-mono text-muted-foreground text-xs">
                  <MiddleTruncate value={destinationPath} />
                </span>
              </div>
            </div>

            {canSwitchMode ? (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>How to add</T>
                </Label>
                <ToggleGroup
                  aria-label={gt`How to add the project`}
                  value={mode ? [mode] : []}
                  onValueChange={(next) => {
                    const value = next[0];
                    if (value !== "clone" && value !== "existing") return;
                    setPreferredMode(value);
                    setPathOverride(null);
                    setSelected(null);
                    setError(null);
                  }}
                >
                  <Toggle value="clone">
                    <T>Clone with Git</T>
                  </Toggle>
                  <Toggle value="existing">
                    <T>Use existing folder</T>
                  </Toggle>
                </ToggleGroup>
              </div>
            ) : null}

            {isCloneMode ? (
              <div className="flex flex-col gap-1.5">
                <Label>
                  <T>Clone over</T>
                </Label>
                {sshUrl && httpsUrl ? (
                  <ToggleGroup
                    aria-label={gt`Clone protocol`}
                    value={protocol ? [protocol] : []}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value !== "ssh" && value !== "https") return;
                      setProtocol(value);
                      setError(null);
                    }}
                  >
                    <Toggle value="ssh">SSH</Toggle>
                    <Toggle value="https">HTTPS</Toggle>
                  </ToggleGroup>
                ) : null}
                <span className="truncate font-mono text-muted-foreground text-xs">
                  {remoteUrl}
                </span>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-path`}>
                {target
                  ? gt`Folder on ${{ machine: target.label }}`
                  : gt`Folder on the other machine`}
              </Label>
              <Input
                id={`${id}-path`}
                dir="ltr"
                font={isExistingMode ? "mono" : "default"}
                {...(isExistingMode
                  ? {
                      placeholder: isWindowsPlatform(targetPlatform)
                        ? gt`C:\\path\\to\\project`
                        : gt`/path/to/project`,
                    }
                  : {})}
                value={destinationPath}
                onChange={(event) => {
                  setPathOverride(resolvePastedPath(destinationPath, event.target.value));
                  setError(null);
                }}
                spellCheck={false}
                autoComplete="off"
              />
              {isExistingMode && target ? (
                <div className="max-h-44 overflow-y-auto rounded-md border">
                  {browseParentPath !== null ? (
                    <button
                      type="button"
                      className={browseRowClassName}
                      onClick={() => {
                        setPathOverride(browseParentPath);
                        setError(null);
                      }}
                    >
                      <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span>..</span>
                    </button>
                  ) : null}
                  {visibleBrowseEntries.slice(0, EXISTING_FOLDER_BROWSE_LIMIT).map((entry) => (
                    <button
                      key={entry.fullPath}
                      type="button"
                      className={browseRowClassName}
                      onClick={() => {
                        setPathOverride(ensureBrowseDirectoryPath(entry.fullPath));
                        setError(null);
                      }}
                    >
                      <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 truncate" dir={textDirection(entry.name)}>
                        {entry.name}
                      </span>
                    </button>
                  ))}
                  {browseQuery.error ? (
                    <p role="alert" className="px-2.5 py-1.5 text-xs text-muted-foreground">
                      {browseQuery.error}
                    </p>
                  ) : browseAccess.isPending ||
                    (browseQuery.isPending && browseQuery.data === null) ? (
                    <p role="status" className="px-2.5 py-1.5 text-xs text-muted-foreground">
                      <T>Loading folders…</T>
                    </p>
                  ) : !browseAccess.canReadFiles ? (
                    <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
                      <T>This connection cannot browse folders. Enter an absolute path.</T>
                    </p>
                  ) : hiddenBrowseCount > 0 ? (
                    <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
                      <T>
                        <Var>{hiddenBrowseCount}</Var> more. Keep typing to narrow the list.
                      </T>
                    </p>
                  ) : browseQuery.isSuccess && visibleBrowseEntries.length === 0 ? (
                    <p className="px-2.5 py-1.5 text-xs text-muted-foreground">
                      {browsePath.filterQuery.length > 0 ? (
                        <T>No matching subfolders.</T>
                      ) : (
                        <T>No subfolders here.</T>
                      )}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>

            {showIgnoredFilesSection ? (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <Label className="flex-1">
                    <T>Copy ignored files</T>
                  </Label>
                  {copyable.length > 0 ? (
                    <>
                      <span className="text-muted-foreground text-xs">
                        {gt`${{ selected: selectedFiles.size }} of ${{ total: allIgnoredFiles.data?.files.length ?? 0 }}`}
                        {selectedBytes > 0 ? ` · ${formatBytes(selectedBytes)}` : ""}
                      </span>
                      <Button type="button" variant="ghost" size="xs" onClick={toggleShownFiles}>
                        {allCopyableSelected
                          ? gt({ context: "select no files" })`None`
                          : gt({ context: "select all files" })`All`}
                      </Button>
                    </>
                  ) : null}
                </div>
                {canSearchFiles && (allIgnoredFiles.data?.truncated || fileQuery.length > 0) ? (
                  // Native search inputs clear on Escape even during IME composition.
                  <Input
                    dir="ltr"
                    size="sm"
                    type="text"
                    role="searchbox"
                    enterKeyHint="search"
                    aria-label={gt`Search ignored files`}
                    placeholder={gt`Search ignored files`}
                    value={fileQuery}
                    maxLength={256}
                    onChange={(event) => setFileQuery(event.target.value)}
                    onKeyDown={(event) => {
                      // Enter would otherwise submit the form.
                      if (event.key === "Enter") event.preventDefault();
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Escape" && (fileQuery || event.repeat)) {
                        event.preventDefault();
                        event.stopPropagation();
                        setFileQuery("");
                      }
                    }}
                    spellCheck={false}
                    autoComplete="off"
                  />
                ) : null}
                {ignoredFiles.error ? (
                  <p className="text-destructive-foreground text-xs">{ignoredFiles.error}</p>
                ) : files.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    {!ignoredFiles.isSuccess
                      ? gt`Finding ignored files…`
                      : searching
                        ? gt`No ignored files match.`
                        : gt`No ignored files to copy.`}
                  </p>
                ) : (
                  <div className="max-h-52 overflow-y-auto rounded-md border">
                    {files.map((file) => (
                      <IgnoredFileRow
                        key={file.path}
                        file={file}
                        checked={selectedFiles.has(file.path)}
                        disabled={atSelectionLimit && !selectedFiles.has(file.path)}
                        onCheckedChange={(checked) => toggleFile(file, checked)}
                      />
                    ))}
                  </div>
                )}
                {ignoredFiles.data?.truncated ? (
                  <p className="text-muted-foreground text-xs">
                    {canSearchFiles
                      ? gt`${plural(
                          { count: files.length },
                          {
                            one: part`Showing the first ${{ count: files.length }} files. Search to find the rest.`,
                            other: part`Showing the first ${{ count: files.length }} files. Search to find the rest.`,
                          },
                        )}`
                      : gt`${plural(
                          { count: files.length },
                          {
                            one: part`Showing the first ${{ count: files.length }} files.`,
                            other: part`Showing the first ${{ count: files.length }} files.`,
                          },
                        )}`}
                  </p>
                ) : null}
                <p className="text-muted-foreground text-xs">
                  {isCloneMode ? (
                    <T>
                      Files are copied after the clone finishes. Folders git ignores whole, like
                      node_modules, are left out.
                    </T>
                  ) : (
                    <T>
                      Optional. Selected files are copied into the existing folder on the other
                      machine.
                    </T>
                  )}
                </p>
              </div>
            ) : null}

            {error ? <p className="text-destructive-foreground text-sm">{error}</p> : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={unavailable || submitting}>
              {submitting
                ? isCloneMode
                  ? gt`Starting…`
                  : gt`Adding…`
                : isCloneMode
                  ? target
                    ? gt`Clone to ${{ machine: target.label }}`
                    : gt`Clone to machine`
                  : target
                    ? gt`Add on ${{ machine: target.label }}`
                    : gt`Add on machine`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function defaultSelection(
  files: readonly ProjectIgnoredFile[],
): ReadonlyMap<string, ProjectIgnoredFile> {
  return new Map(
    files
      .filter(
        (file) => file.byteLength <= COPYABLE_FILE_MAX_BYTES && isDefaultCopiedFile(file.path),
      )
      .map((file) => [file.path, file]),
  );
}

function IgnoredFileRow({
  file,
  checked,
  disabled,
  onCheckedChange,
}: {
  file: ProjectIgnoredFile;
  checked: boolean;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const gt = useGT();
  const tooLarge = file.byteLength > COPYABLE_FILE_MAX_BYTES;
  return (
    <label className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-sm not-last:border-b has-disabled:cursor-not-allowed has-disabled:opacity-64">
      <Checkbox
        checked={checked}
        disabled={tooLarge || disabled}
        onCheckedChange={onCheckedChange}
      />
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{file.path}</span>
      <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
        {tooLarge ? gt`Over 1 MB` : formatBytes(file.byteLength)}
      </span>
    </label>
  );
}
