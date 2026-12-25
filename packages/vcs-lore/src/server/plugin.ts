import { defineVcsPlugin, VCS_PLUGIN_API_VERSION } from "@t3tools/vcs-core/server/plugin";

import { loreVcsDefinition } from "../shared/definition.ts";
import { makeLoreVcsDriver } from "./LoreVcsDriver.ts";

export const loreVcsPlugin = defineVcsPlugin({
  apiVersion: VCS_PLUGIN_API_VERSION,
  kind: "lore",
  definition: loreVcsDefinition,
  make: makeLoreVcsDriver(),
});

export const plugin = loreVcsPlugin;
export default loreVcsPlugin;
