import type { VcsStatusResult } from "@t3tools/contracts/git";
import { gitVcsDefinition } from "@t3tools/vcs-git/shared/definition";
import { loreVcsDefinition } from "@t3tools/vcs-lore/shared/definition";
import { perforceVcsDefinition } from "@t3tools/vcs-perforce/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { buildMenuItems, resolveQuickAction } from "./state/gitActions.ts";
import {
  addVcsPluginModule,
  isVcsPluginEnabled,
  removeVcsPluginModule,
  resolveEffectiveDefaultVcsPlugin,
  toggleVcsPluginMap,
  vcsCapabilitiesForStatus,
  vcsCapabilitySummaryLabels,
  vcsTerminologyForStatus,
} from "./vcsPlugins.ts";

const baseLoreStatus: VcsStatusResult = {
  isRepo: true,
  vcsKind: "lore",
  capabilities: loreVcsDefinition.capabilities,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/assets",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
};

describe("vcsPlugins", () => {
  it("enables Lore and Perforce by default and keeps Git disabled by default", () => {
    expect(isVcsPluginEnabled("lore", {})).toBe(true);
    expect(isVcsPluginEnabled("perforce", {})).toBe(true);
    expect(isVcsPluginEnabled("git", {})).toBe(false);
    expect(isVcsPluginEnabled("git", { git: true })).toBe(true);
    expect(isVcsPluginEnabled("lore", { lore: false })).toBe(false);
    expect(isVcsPluginEnabled("perforce", { perforce: false })).toBe(false);
  });

  it("resolves effective default VCS plugin from enabled plugins", () => {
    expect(
      resolveEffectiveDefaultVcsPlugin({
        defaultVcsPlugin: null,
        enabledVcsPlugins: {},
      }),
    ).toBe("lore");

    expect(
      resolveEffectiveDefaultVcsPlugin({
        defaultVcsPlugin: "git",
        enabledVcsPlugins: { git: false },
      }),
    ).toBe("lore");

    expect(
      resolveEffectiveDefaultVcsPlugin({
        defaultVcsPlugin: "git",
        enabledVcsPlugins: { git: true },
      }),
    ).toBe("git");

    expect(
      resolveEffectiveDefaultVcsPlugin({
        defaultVcsPlugin: null,
        enabledVcsPlugins: { lore: false, perforce: false, git: false },
      }),
    ).toBeNull();
  });

  it("toggles plugin enablement and deduplicates external plugin module entries", () => {
    const toggled = toggleVcsPluginMap({}, "git", true);
    expect(toggled).toEqual({ git: true });

    const added = addVcsPluginModule([], "  /opt/plugins/my-vcs.mjs  ");
    expect(added).toEqual(["/opt/plugins/my-vcs.mjs"]);
    expect(addVcsPluginModule(added, "/opt/plugins/my-vcs.mjs")).toEqual([
      "/opt/plugins/my-vcs.mjs",
    ]);
    expect(removeVcsPluginModule(added, "/opt/plugins/my-vcs.mjs")).toEqual([]);
  });

  it("resolves capabilities, terminology, and capability labels for Lore, Perforce, and Git", () => {
    expect(vcsCapabilitiesForStatus(baseLoreStatus).supportsChangeRequests).toBe(false);
    expect(vcsCapabilitiesForStatus(baseLoreStatus).supportsFileLocks).toBe(true);
    expect(vcsTerminologyForStatus(baseLoreStatus)).toEqual({
      branch: "Branch",
      commit: "Revision",
      pull: "Sync",
      push: "Push",
      worktree: "Instance",
    });
    expect(vcsCapabilitySummaryLabels(loreVcsDefinition.capabilities)).toEqual([
      "Branches",
      "Instances",
      "File locks",
      "Checkpoints",
    ]);
    expect(vcsCapabilitySummaryLabels(perforceVcsDefinition.capabilities)).toEqual([
      "Streams",
      "File locks",
      "Shelves",
      "Checkpoints",
    ]);
    expect(vcsCapabilitySummaryLabels(gitVcsDefinition.capabilities)).toEqual([
      "Branches",
      "Worktrees",
      "Checkpoints",
      "Change requests",
    ]);
  });

  it("hides PR actions and uses Lore Sync terminology in gitActions", () => {
    const items = buildMenuItems({ ...baseLoreStatus, hasWorkingTreeChanges: true }, false, true);
    expect(items.map((item) => item.id)).toEqual(["commit", "push"]);

    const dirtyQuickAction = resolveQuickAction(
      { ...baseLoreStatus, hasWorkingTreeChanges: true },
      false,
      false,
      true,
    );
    expect(dirtyQuickAction).toEqual({
      label: "Commit & push",
      disabled: false,
      kind: "run_action",
      action: "commit_push",
    });

    const behindQuickAction = resolveQuickAction(
      { ...baseLoreStatus, behindCount: 3 },
      false,
      false,
      true,
    );
    expect(behindQuickAction).toEqual({
      label: "Sync",
      disabled: false,
      kind: "run_pull",
    });

    const aheadQuickAction = resolveQuickAction(
      { ...baseLoreStatus, aheadCount: 2, aheadOfDefaultCount: 2 },
      false,
      false,
      true,
    );
    expect(aheadQuickAction).toEqual({
      label: "Push",
      disabled: false,
      kind: "run_action",
      action: "push",
    });
  });
});
