import type { VcsStatusResult } from "@t3tools/contracts/git";
import type { VcsDiscoveryItem } from "@t3tools/contracts/sourceControl";
import type {
  VcsDriverCapabilities,
  VcsDriverKind,
  VcsPluginTerminology,
} from "@t3tools/contracts/vcs";
import {
  defaultUnsupportedVcsCapabilities,
  resolveVcsPluginEnabled,
  type VcsPluginDefinition,
} from "@t3tools/vcs-core/shared/definition";
import { gitVcsDefinition } from "@t3tools/vcs-git/shared/definition";
import { loreVcsDefinition } from "@t3tools/vcs-lore/shared/definition";
import { perforceVcsDefinition } from "@t3tools/vcs-perforce/shared/definition";
import { mSource, msg, type M } from "gt-i18n";

import { sourceControlInstallHintText } from "./contractLabels.ts";

export const BUILT_IN_VCS_DEFINITIONS: ReadonlyArray<VcsPluginDefinition> = [
  loreVcsDefinition,
  perforceVcsDefinition,
  gitVcsDefinition,
];

function findBuiltInVcsDefinition(kind: VcsDriverKind): VcsPluginDefinition | undefined {
  return BUILT_IN_VCS_DEFINITIONS.find((definition) => definition.kind === kind);
}

export function isVcsPluginEnabled(
  kind: VcsDriverKind,
  enabledVcsPlugins: Readonly<Record<string, boolean>> | undefined,
  defaultEnabledOverride?: boolean,
): boolean {
  const builtIn = findBuiltInVcsDefinition(kind);
  const defaultEnabled = defaultEnabledOverride ?? builtIn?.defaultEnabled ?? true;
  return resolveVcsPluginEnabled({ kind, defaultEnabled }, enabledVcsPlugins);
}

export function isVcsDiscoveryItemEnabled(
  item: Pick<VcsDiscoveryItem, "kind" | "enabled" | "defaultEnabled">,
  enabledVcsPlugins: Readonly<Record<string, boolean>> | undefined,
): boolean {
  if (enabledVcsPlugins && Object.hasOwn(enabledVcsPlugins, item.kind)) {
    const explicit = enabledVcsPlugins[item.kind];
    if (explicit !== undefined) return explicit;
  }
  if (item.defaultEnabled !== undefined) return item.defaultEnabled;
  const builtIn = findBuiltInVcsDefinition(item.kind);
  if (builtIn) return builtIn.defaultEnabled;
  return item.enabled;
}

export function toggleVcsPluginMap(
  current: Readonly<Record<string, boolean>> | undefined,
  kind: VcsDriverKind,
  enabled: boolean,
): Record<string, boolean> {
  return {
    ...current,
    [kind]: enabled,
  };
}

export function resolveEffectiveDefaultVcsPlugin(input: {
  readonly defaultVcsPlugin: VcsDriverKind | null | undefined;
  readonly enabledVcsPlugins: Readonly<Record<string, boolean>> | undefined;
  readonly discoveredItems?: ReadonlyArray<VcsDiscoveryItem>;
}): VcsDriverKind | null {
  const candidates: ReadonlyArray<{
    readonly kind: VcsDriverKind;
    readonly defaultEnabled: boolean;
    readonly implemented: boolean;
  }> =
    input.discoveredItems && input.discoveredItems.length > 0
      ? input.discoveredItems.map((item) => ({
          kind: item.kind,
          defaultEnabled:
            item.defaultEnabled ?? findBuiltInVcsDefinition(item.kind)?.defaultEnabled ?? true,
          implemented: item.implemented,
        }))
      : BUILT_IN_VCS_DEFINITIONS.map((definition) => ({
          kind: definition.kind,
          defaultEnabled: definition.defaultEnabled,
          implemented: true,
        }));

  const enabledKinds = candidates
    .filter(
      (candidate) =>
        candidate.implemented &&
        isVcsPluginEnabled(candidate.kind, input.enabledVcsPlugins, candidate.defaultEnabled),
    )
    .map((candidate) => candidate.kind);

  if (input.defaultVcsPlugin && enabledKinds.includes(input.defaultVcsPlugin)) {
    return input.defaultVcsPlugin;
  }
  return enabledKinds[0] ?? null;
}

export function vcsCapabilitiesForStatus(
  status: Pick<VcsStatusResult, "isRepo" | "vcsKind" | "capabilities"> | null | undefined,
): VcsDriverCapabilities {
  if (status?.capabilities) {
    return status.capabilities;
  }
  if (status?.vcsKind) {
    const builtIn = findBuiltInVcsDefinition(status.vcsKind);
    if (builtIn) return builtIn.capabilities;
    return defaultUnsupportedVcsCapabilities(status.vcsKind);
  }
  // Legacy servers omit vcsKind/capabilities on Git repositories.
  if (status?.isRepo) {
    return gitVcsDefinition.capabilities;
  }
  return defaultUnsupportedVcsCapabilities("unknown");
}

export interface ResolvedVcsTerminology {
  readonly branch: string;
  readonly commit: string;
  readonly pull: string;
  readonly push: string;
  readonly worktree: string;
}

export function vcsTerminologyForCapabilities(
  capabilities: Pick<VcsDriverCapabilities, "terminology"> | null | undefined,
): ResolvedVcsTerminology {
  const terms: VcsPluginTerminology | undefined = capabilities?.terminology;
  return {
    branch: terms?.branch ?? "Branch",
    commit: terms?.commit ?? "Commit",
    pull: terms?.pull ?? "Pull",
    push: terms?.push ?? "Push",
    worktree: terms?.worktree ?? "Worktree",
  };
}

export function vcsTerminologyForStatus(
  status: Pick<VcsStatusResult, "isRepo" | "vcsKind" | "capabilities"> | null | undefined,
): ResolvedVcsTerminology {
  return vcsTerminologyForCapabilities(vcsCapabilitiesForStatus(status));
}

export function vcsCapabilitySummaryLabels(
  capabilities: VcsDriverCapabilities | undefined,
  resolve: M = mSource,
): ReadonlyArray<string> {
  if (!capabilities) return [];
  const terms = vcsTerminologyForCapabilities(capabilities);
  const labels: Array<string> = [];
  if (capabilities.supportsBranches) {
    labels.push(terms.branch === "Stream" ? resolve(msg("Streams")) : resolve(msg("Branches")));
  }
  if (capabilities.supportsWorktrees) {
    labels.push(terms.worktree === "Worktree" ? resolve(msg("Worktrees")) : `${terms.worktree}s`);
  }
  if (capabilities.supportsFileLocks) labels.push(resolve(msg("File locks")));
  if (capabilities.supportsShelves) labels.push(resolve(msg("Shelves")));
  if (capabilities.supportsCheckpoints) labels.push(resolve(msg("Checkpoints")));
  if (capabilities.supportsChangeRequests) labels.push(resolve(msg("Change requests")));
  return labels;
}

export function vcsDiscoveryItemSummary(
  item: VcsDiscoveryItem,
  enabled: boolean,
  resolve: M = mSource,
): string {
  if (!item.implemented) {
    return resolve(msg`Support for ${{ label: item.label }} is coming soon.`);
  }
  const installHint = sourceControlInstallHintText(item.installHint, resolve);
  if (!enabled) {
    if (item.status !== "available") {
      return resolve(msg`Disabled · CLI not found on server (${{ installHint }})`);
    }
    return resolve(msg`Disabled · Enable to detect and use ${{ label: item.label }} repositories.`);
  }
  if (item.status !== "available") {
    return resolve(msg`Enabled · Not available on this server: ${{ installHint }}`);
  }
  return resolve(msg("Enabled · Available"));
}

export function vcsInitActionLabel(
  defaultKind: VcsDriverKind | null,
  discoveredItems?: ReadonlyArray<VcsDiscoveryItem>,
  resolve: M = mSource,
): string {
  if (!defaultKind) {
    return resolve(msg("Initialize repository"));
  }
  const label =
    discoveredItems?.find((item) => item.kind === defaultKind)?.label ??
    findBuiltInVcsDefinition(defaultKind)?.label ??
    defaultKind;
  return resolve(msg`Initialize ${{ label }}`);
}

function normalizeVcsPluginModuleEntry(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function addVcsPluginModule(
  modules: ReadonlyArray<string>,
  raw: string,
): ReadonlyArray<string> {
  const normalized = normalizeVcsPluginModuleEntry(raw);
  if (!normalized || modules.includes(normalized)) {
    return modules;
  }
  return [...modules, normalized];
}

export function removeVcsPluginModule(
  modules: ReadonlyArray<string>,
  target: string,
): ReadonlyArray<string> {
  return modules.filter((entry) => entry !== target);
}
