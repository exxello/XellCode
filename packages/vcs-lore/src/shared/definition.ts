import { defineVcsPluginDefinition } from "@t3tools/vcs-core/shared/definition";

export const loreVcsDefinition = defineVcsPluginDefinition({
  kind: "lore",
  label: "Lore",
  description:
    "Epic Games Lore version control system for code and large binary assets, with branches, parallel instances, sync, file locking, and filesystem checkpoints.",
  defaultEnabled: true,
  executable: "lore",
  versionArgs: ["--version"],
  installHint:
    "Install Lore from https://github.com/EpicGames/lore and make sure the lore CLI is on your PATH.",
  metadataDirNames: [".lore"],
  ignoreFileNames: [".loreignore"],
  capabilities: {
    kind: "lore",
    label: "Lore",
    supportsBranches: true,
    supportsWorktrees: true,
    supportsBookmarks: false,
    supportsCommit: true,
    supportsPush: true,
    supportsPull: true,
    supportsDiff: true,
    supportsCheckpoints: true,
    supportsRemoteHosting: false,
    supportsChangeRequests: false,
    supportsFileLocks: true,
    supportsAtomicSnapshot: true,
    supportsPushDefaultRemote: true,
    supportsSubmodules: false,
    supportsHooks: false,
    supportsBundleHandoff: false,
    ignoreClassifier: "git-compatible-fallback",
    terminology: {
      branch: "Branch",
      commit: "Revision",
      pull: "Sync",
      push: "Push",
      worktree: "Instance",
    },
  },
});
