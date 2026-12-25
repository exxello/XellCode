import { defineVcsPluginDefinition } from "@t3tools/vcs-core/shared/definition";

export const perforceVcsDefinition = defineVcsPluginDefinition({
  kind: "perforce",
  label: "Perforce",
  description:
    "Perforce Helix Core Streams version control for large repositories and binary assets, with streams, sync, submit, shelves, file locking, and filesystem checkpoints.",
  defaultEnabled: true,
  executable: "p4",
  versionArgs: ["-V"],
  installHint:
    "Install the Perforce Helix Core CLI (p4) from https://www.perforce.com/downloads/helix-command-line-client-p4 and make sure p4 is on your PATH.",
  metadataDirNames: [".p4config"],
  ignoreFileNames: [".p4ignore"],
  capabilities: {
    kind: "perforce",
    label: "Perforce",
    supportsBranches: true,
    supportsWorktrees: false,
    supportsBookmarks: false,
    supportsCommit: true,
    supportsPush: true,
    supportsPull: true,
    supportsDiff: true,
    supportsCheckpoints: true,
    supportsRemoteHosting: false,
    supportsChangeRequests: false,
    supportsFileLocks: true,
    supportsShelves: true,
    supportsAtomicSnapshot: true,
    supportsPushDefaultRemote: true,
    supportsSubmodules: false,
    supportsHooks: false,
    supportsBundleHandoff: false,
    ignoreClassifier: "git-compatible-fallback",
    terminology: {
      branch: "Stream",
      commit: "Submit",
      pull: "Sync",
      push: "Shelve",
      worktree: "Workspace",
    },
  },
});
