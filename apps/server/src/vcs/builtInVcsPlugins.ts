import type { VcsPlugin } from "@t3tools/vcs-core/server/plugin";
import type { VcsPluginDefinition } from "@t3tools/vcs-core/shared/definition";
import { gitVcsDefinition } from "@t3tools/vcs-git/shared/definition";
import { loreVcsDefinition } from "@t3tools/vcs-lore/shared/definition";
import { perforceVcsDefinition } from "@t3tools/vcs-perforce/shared/definition";
import * as Context from "effect/Context";

export type VcsPluginModuleLoader = () => Promise<{ readonly plugin: VcsPlugin }>;

export interface BuiltInVcsPluginEntry {
  readonly definition: VcsPluginDefinition;
  readonly load: VcsPluginModuleLoader;
}

/**
 * Built-in VCS plugin catalog.
 *
 * This is the sole server module that references concrete VCS plugin packages.
 * Each plugin's runtime driver module is dynamically imported on first use,
 * and only when that plugin is enabled.
 */
const BUILT_IN_VCS_PLUGINS: ReadonlyArray<BuiltInVcsPluginEntry> = [
  {
    definition: loreVcsDefinition,
    load: () => import("@t3tools/vcs-lore/server/plugin"),
  },
  {
    definition: perforceVcsDefinition,
    load: () => import("@t3tools/vcs-perforce/server/plugin"),
  },
  {
    definition: gitVcsDefinition,
    load: () => import("@t3tools/vcs-git/server/plugin"),
  },
];

/** @public */
export const BuiltInVcsPluginCatalog = Context.Reference<ReadonlyArray<BuiltInVcsPluginEntry>>(
  "t3/vcs/BuiltInVcsPluginCatalog",
  {
    defaultValue: () => BUILT_IN_VCS_PLUGINS,
  },
);
