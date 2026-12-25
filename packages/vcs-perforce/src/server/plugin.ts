import { defineVcsPlugin, VCS_PLUGIN_API_VERSION } from "@t3tools/vcs-core/server/plugin";

import { perforceVcsDefinition } from "../shared/definition.ts";
import { makePerforceVcsDriver } from "./PerforceVcsDriver.ts";

export const perforceVcsPlugin = defineVcsPlugin({
  apiVersion: VCS_PLUGIN_API_VERSION,
  kind: "perforce",
  definition: perforceVcsDefinition,
  make: makePerforceVcsDriver(),
});

export const plugin = perforceVcsPlugin;
export default perforceVcsPlugin;
