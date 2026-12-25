import type { VcsDriverCapabilities, VcsDriverKind } from "@t3tools/contracts/vcs";

/**
 * Browser- and React Native-safe metadata describing a VCS plugin.
 * Every built-in and external VCS plugin declares one of these.
 */
export interface VcsPluginDefinition {
  readonly kind: VcsDriverKind;
  readonly label: string;
  readonly description: string;
  /** Whether the plugin is active when the user has not explicitly enabled or disabled it. */
  readonly defaultEnabled: boolean;
  /** CLI binary probed during server discovery, when the plugin shells out to a CLI. */
  readonly executable?: string;
  /** Arguments passed to `executable` during discovery (for example, `["--version"]`). */
  readonly versionArgs?: ReadonlyArray<string>;
  /** Guidance shown in Settings when `executable` is missing on the server host. */
  readonly installHint: string;
  /** Directory or marker names owned by this VCS (for example, `[".lore"]` or `[".git"]`). */
  readonly metadataDirNames: ReadonlyArray<string>;
  /** Ignore file names respected by this VCS (for example, `[".loreignore"]` or `[".gitignore"]`). */
  readonly ignoreFileNames: ReadonlyArray<string>;
  readonly capabilities: VcsDriverCapabilities;
}

export const defineVcsPluginDefinition = (definition: VcsPluginDefinition): VcsPluginDefinition =>
  definition;

/** Resolves whether a VCS plugin is enabled given an environment/project override map. */
export function resolveVcsPluginEnabled(
  definition: Pick<VcsPluginDefinition, "kind" | "defaultEnabled">,
  enabledPlugins?: Readonly<Record<string, boolean>>,
): boolean {
  if (enabledPlugins && Object.hasOwn(enabledPlugins, definition.kind)) {
    const explicit = enabledPlugins[definition.kind];
    if (explicit !== undefined) return explicit;
  }
  return definition.defaultEnabled;
}

export function defaultUnsupportedVcsCapabilities(
  kind: VcsDriverKind,
  label?: string,
): VcsDriverCapabilities {
  return {
    kind,
    ...(label === undefined ? {} : { label }),
    supportsBranches: false,
    supportsWorktrees: false,
    supportsBookmarks: false,
    supportsCommit: false,
    supportsPush: false,
    supportsPull: false,
    supportsDiff: false,
    supportsCheckpoints: false,
    supportsRemoteHosting: false,
    supportsChangeRequests: false,
    supportsFileLocks: false,
    supportsAtomicSnapshot: false,
    supportsPushDefaultRemote: false,
    supportsSubmodules: false,
    supportsHooks: false,
    supportsBundleHandoff: false,
    ignoreClassifier: "git-compatible-fallback",
  };
}
