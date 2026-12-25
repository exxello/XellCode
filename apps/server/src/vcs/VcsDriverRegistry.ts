import {
  DEFAULT_SERVER_SETTINGS,
  type ProjectSettingsOverrides,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import {
  type VcsDriverKind,
  type VcsError,
  type VcsPluginSource,
  type VcsRepositoryIdentity,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts/vcs";
import type { VcsDriverInstance } from "@t3tools/vcs-core/server/VcsDriver";
import { VcsCheckpointPreparation, VcsHost } from "@t3tools/vcs-core/server/VcsHost";
import type { VcsPlugin } from "@t3tools/vcs-core/server/plugin";
import {
  resolveVcsPluginEnabled,
  type VcsPluginDefinition,
} from "@t3tools/vcs-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettingsServiceModule from "../serverSettings.ts";
import { BuiltInVcsPluginCatalog, type VcsPluginModuleLoader } from "./builtInVcsPlugins.ts";
import { loadExternalVcsPlugins } from "./ExternalVcsPluginLoader.ts";
import * as ServerVcsHost from "./ServerVcsHost.ts";
import * as VcsProjectConfig from "./VcsProjectConfig.ts";

const DETECTION_CACHE_CAPACITY = 2_048;
const DETECTION_CACHE_TTL = Duration.minutes(5);

export interface VcsDriverResolveInput {
  readonly cwd: string;
  readonly requestedKind?: VcsDriverKind | "auto";
}

export interface VcsDriverHandle {
  readonly kind: VcsDriverKind;
  readonly repository: VcsRepositoryIdentity;
  readonly driver: VcsDriverInstance;
}

export interface RegisteredVcsPluginInfo {
  readonly kind: VcsDriverKind;
  readonly definition: VcsPluginDefinition;
  readonly source: VcsPluginSource;
  readonly enabled: boolean;
  readonly moduleSpecifier?: string;
}

export class VcsDriverRegistry extends Context.Service<
  VcsDriverRegistry,
  {
    readonly get: (
      kind: VcsDriverKind,
      options?: { readonly cwd?: string; readonly allowDisabled?: boolean },
    ) => Effect.Effect<VcsDriverInstance, VcsError>;
    readonly detect: (
      input: VcsDriverResolveInput,
    ) => Effect.Effect<VcsDriverHandle | null, VcsError>;
    readonly resolve: (input: VcsDriverResolveInput) => Effect.Effect<VcsDriverHandle, VcsError>;
    readonly isEnabled: (kind: VcsDriverKind, cwd?: string) => Effect.Effect<boolean>;
    readonly listPlugins: (cwd?: string) => Effect.Effect<ReadonlyArray<RegisteredVcsPluginInfo>>;
    readonly metadataDirNames: Effect.Effect<ReadonlyArray<string>>;
    readonly resolveDefaultProvisioningKind: (
      cwd?: string,
    ) => Effect.Effect<VcsDriverKind, VcsUnsupportedOperationError>;
    readonly reloadExternalPlugins: Effect.Effect<void>;
    readonly invalidateCache: Effect.Effect<void>;
  }
>()("t3/vcs/VcsDriverRegistry") {}

interface PluginEntry {
  readonly definition: VcsPluginDefinition;
  readonly source: VcsPluginSource;
  readonly moduleSpecifier?: string;
  readonly loadPlugin: () => Effect.Effect<VcsPlugin, VcsError>;
}

function detectionCacheKey(cwd: string, kind: VcsDriverKind): string {
  return `${kind}\0${cwd}`;
}

function parseDetectionCacheKey(key: string): {
  readonly cwd: string;
  readonly kind: VcsDriverKind;
} {
  const separatorIndex = key.indexOf("\0");
  return {
    kind: key.slice(0, separatorIndex) as VcsDriverKind,
    cwd: key.slice(separatorIndex + 1),
  };
}

function isWithinDirectory(path: Path.Path, candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const secureRandom = yield* SecureRandom.SecureRandom;
  const vcsHost = yield* VcsHost;
  const projectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const builtInCatalog = yield* BuiltInVcsPluginCatalog;
  const serverScope = yield* Effect.scope;

  const settingsServiceOpt = yield* Effect.serviceOption(
    ServerSettingsServiceModule.ServerSettingsService,
  );
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);

  const readServerSettings = Option.match(settingsServiceOpt, {
    onSome: (service) =>
      service.getSettings.pipe(Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS)),
    onNone: () => Effect.succeed(DEFAULT_SERVER_SETTINGS),
  });

  const readProjectOverrides = Effect.fn("VcsDriverRegistry.readProjectOverrides")(function* (
    cwd: string | undefined,
  ) {
    if (!cwd || Option.isNone(projectStoreOpt)) return undefined;
    const settings = yield* readServerSettings;
    const overridesByProject = settings.projectSettingsOverrides;
    if (Object.keys(overridesByProject).length === 0) return undefined;
    const projects = yield* projectStoreOpt.value.listShells().pipe(Effect.orElseSucceed(() => []));
    // Prefer the deepest matching workspace root when projects are nested.
    let bestMatch: {
      readonly rootLen: number;
      readonly settings: ProjectSettingsOverrides;
    } | null = null;
    for (const project of projects) {
      const overrides = overridesByProject[project.id];
      if (!overrides) continue;
      if (isWithinDirectory(path, cwd, project.workspaceRoot)) {
        const rootLen = project.workspaceRoot.length;
        if (!bestMatch || rootLen > bestMatch.rootLen) {
          bestMatch = { rootLen, settings: overrides };
        }
      }
    }
    return bestMatch?.settings;
  });

  const entries = new Map<VcsDriverKind, PluginEntry>();
  const registerBuiltInEntries = () => {
    for (const entry of builtInCatalog) {
      entries.set(entry.definition.kind, {
        definition: entry.definition,
        source: "builtin",
        loadPlugin: () =>
          Effect.tryPromise({
            try: () => (entry.load as VcsPluginModuleLoader)(),
            catch: (cause) =>
              new VcsUnsupportedOperationError({
                operation: "VcsDriverRegistry.loadBuiltInPlugin",
                kind: entry.definition.kind,
                detail: `Failed to load built-in "${entry.definition.kind}" VCS plugin: ${
                  cause instanceof Error ? cause.message : String(cause)
                }`,
              }),
          }).pipe(Effect.map((mod) => mod.plugin)),
      });
    }
  };
  registerBuiltInEntries();

  let lastExternalSignature = "";

  const refreshExternalPlugins = Effect.fn("VcsDriverRegistry.refreshExternalPlugins")(function* (
    settings: ServerSettings,
    force = false,
  ) {
    const signature = settings.vcsPluginModules.join("\0");
    if (!force && signature === lastExternalSignature && lastExternalSignature !== "") {
      return;
    }
    lastExternalSignature = signature;

    // Remove previously loaded external entries before re-scanning so removed modules disappear.
    for (const [kind, entry] of entries.entries()) {
      if (entry.source === "external") {
        entries.delete(kind);
      }
    }

    const loadedExternal = yield* loadExternalVcsPlugins({
      stateDir: vcsHost.config.stateDir,
      configuredModules: settings.vcsPluginModules,
    });

    for (const { plugin, moduleSpecifier } of loadedExternal) {
      entries.set(plugin.kind, {
        definition: plugin.definition,
        source: "external",
        moduleSpecifier,
        loadPlugin: () => Effect.succeed(plugin),
      });
    }
  });

  // Load external plugins once at startup.
  yield* refreshExternalPlugins(yield* readServerSettings, true);

  const instanceCache = yield* Cache.makeWith<VcsDriverKind, VcsDriverInstance, VcsError>(
    (kind) =>
      Effect.gen(function* () {
        const entry = entries.get(kind);
        if (!entry) {
          return yield* new VcsUnsupportedOperationError({
            operation: "VcsDriverRegistry.get",
            kind,
            detail: `No "${kind}" VCS plugin is registered.`,
          });
        }
        const plugin = yield* entry.loadPlugin();
        const pluginScope = yield* Scope.fork(serverScope);
        return yield* plugin.make.pipe(
          Effect.provideService(VcsHost, vcsHost),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(SecureRandom.SecureRandom, secureRandom),
          Scope.provide(pluginScope),
          Effect.onError((cause) => Scope.close(pluginScope, Exit.failCause(cause))),
        );
      }),
    {
      capacity: Number.POSITIVE_INFINITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const isPluginEnabledWith = (
    entry: PluginEntry,
    settings: ServerSettings,
    projectOverrides: ProjectSettingsOverrides | undefined,
    explicitProjectConfigKind: VcsDriverKind | "auto",
  ): boolean => {
    const kind = entry.definition.kind;
    if (projectOverrides?.enabledVcsPlugins?.[kind] !== undefined) {
      return projectOverrides.enabledVcsPlugins[kind]!;
    }
    if (explicitProjectConfigKind === kind) {
      return true;
    }
    return resolveVcsPluginEnabled(entry.definition, settings.enabledVcsPlugins);
  };

  const isEnabled: VcsDriverRegistry["Service"]["isEnabled"] = Effect.fn(
    "VcsDriverRegistry.isEnabled",
  )(function* (kind, cwd) {
    const settings = yield* readServerSettings;
    yield* refreshExternalPlugins(settings);
    const entry = entries.get(kind);
    if (!entry) return false;
    const projectOverrides = yield* readProjectOverrides(cwd);
    const configuredKind = cwd
      ? yield* projectConfig.resolveKind({ cwd, requestedKind: "auto" })
      : ("auto" as const);
    return isPluginEnabledWith(entry, settings, projectOverrides, configuredKind);
  });

  const get: VcsDriverRegistry["Service"]["get"] = Effect.fn("VcsDriverRegistry.get")(
    function* (kind, options) {
      const settings = yield* readServerSettings;
      yield* refreshExternalPlugins(settings);
      const entry = entries.get(kind);
      if (!entry) {
        return yield* new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.get",
          kind,
          detail: `No "${kind}" VCS plugin is registered.`,
        });
      }
      if (!options?.allowDisabled) {
        const projectOverrides = yield* readProjectOverrides(options?.cwd);
        const configuredKind = options?.cwd
          ? yield* projectConfig.resolveKind({ cwd: options.cwd, requestedKind: "auto" })
          : ("auto" as const);
        const enabled = isPluginEnabledWith(entry, settings, projectOverrides, configuredKind);
        if (!enabled) {
          return yield* new VcsUnsupportedOperationError({
            operation: "VcsDriverRegistry.get",
            kind,
            detail: `The "${entry.definition.label}" VCS plugin is disabled. Enable it in Settings → Source Control or in project settings.`,
          });
        }
      }
      return yield* Cache.get(instanceCache, kind);
    },
  );

  const detectWithDriver = Effect.fn("VcsDriverRegistry.detectWithDriver")(function* (
    kind: VcsDriverKind,
    driver: VcsDriverInstance,
    cwd: string,
  ) {
    // Status, review, and source control treat an unreadable repository probe as none at all.
    const repository = yield* driver.detectRepository(cwd).pipe(
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          error.operation.endsWith(".probeWorkTree") ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (!repository) {
      return null;
    }
    return {
      kind,
      repository,
      driver,
    } satisfies VcsDriverHandle;
  });

  const foldersBelowRoot = (cwd: string, rootPath: string) => {
    const relative = path.relative(path.resolve(rootPath), path.resolve(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return [cwd];
    }
    return Array.from({ length: relative.split(path.sep).length }, (_, levelsUp) =>
      path.resolve(cwd, ...Array<string>(levelsUp).fill("..")),
    );
  };

  const readDiskState = (
    cwd: string,
    repository: VcsRepositoryIdentity,
    metadataDirNames: ReadonlyArray<string>,
  ) =>
    Effect.all({
      metadataEntries: Effect.forEach(foldersBelowRoot(cwd, repository.rootPath), (folder) =>
        Effect.forEach(metadataDirNames, (dirName) =>
          fileSystem.exists(path.join(folder, dirName)),
        ).pipe(Effect.map((flags) => flags.some(Boolean))),
      ),
      repositoryOnDisk: Effect.forEach(
        repository.metadataPath === null
          ? [cwd]
          : [cwd, path.resolve(cwd, repository.metadataPath)],
        (target) => fileSystem.exists(target),
      ).pipe(Effect.map((results) => results.every(Boolean))),
    }).pipe(Effect.orElseSucceed(() => null));

  const detectionCache = yield* Cache.makeWith<
    string,
    {
      readonly handle: VcsDriverHandle;
      readonly metadataEntries: ReadonlyArray<boolean>;
    } | null,
    VcsError
  >(
    (key) =>
      Effect.gen(function* () {
        const { cwd, kind } = parseDetectionCacheKey(key);
        const driver = yield* get(kind, { cwd, allowDisabled: true });
        const handle = yield* detectWithDriver(kind, driver, cwd);
        if (handle === null) return null;
        const disk = yield* readDiskState(
          cwd,
          handle.repository,
          handle.driver.definition.metadataDirNames,
        );
        return { handle, metadataEntries: disk?.metadataEntries ?? [] };
      }),
    {
      capacity: DETECTION_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (detected) => (detected === null ? Duration.zero : DETECTION_CACHE_TTL),
        onFailure: () => Duration.zero,
      }),
    },
  );

  const detectSingleKind = Effect.fn("VcsDriverRegistry.detectSingleKind")(function* (
    cwd: string,
    kind: VcsDriverKind,
  ) {
    if (yield* VcsCheckpointPreparation) {
      const driver = yield* get(kind, { cwd, allowDisabled: true });
      return yield* detectWithDriver(kind, driver, cwd);
    }
    const key = detectionCacheKey(cwd, kind);
    const cached = yield* Cache.get(detectionCache, key);
    if (cached === null) return null;
    const disk = yield* readDiskState(
      cwd,
      cached.handle.repository,
      cached.handle.driver.definition.metadataDirNames,
    );
    if (
      disk?.repositoryOnDisk &&
      disk.metadataEntries.length === cached.metadataEntries.length &&
      disk.metadataEntries.every((exists, index) => exists === cached.metadataEntries[index])
    ) {
      return cached.handle;
    }
    yield* Cache.invalidate(detectionCache, key);
    return (yield* Cache.get(detectionCache, key))?.handle ?? null;
  });

  const orderedCandidateKinds = Effect.fn("VcsDriverRegistry.orderedCandidateKinds")(function* (
    input: VcsDriverResolveInput,
  ) {
    const settings = yield* readServerSettings;
    yield* refreshExternalPlugins(settings);
    const projectOverrides = yield* readProjectOverrides(input.cwd);
    const configKind = yield* projectConfig.resolveKind({
      cwd: input.cwd,
      requestedKind: "auto",
    });

    const requested =
      input.requestedKind !== undefined &&
      input.requestedKind !== "auto" &&
      input.requestedKind !== "unknown"
        ? input.requestedKind
        : configKind !== "auto" && configKind !== "unknown"
          ? configKind
          : "auto";

    if (requested !== "auto") {
      const entry = entries.get(requested);
      if (!entry) {
        return yield* new VcsUnsupportedOperationError({
          operation: "VcsDriverRegistry.detect",
          kind: requested,
          detail: `No "${requested}" VCS plugin is registered.`,
        });
      }
      const explicitAllow =
        input.requestedKind === requested
          ? isPluginEnabledWith(entry, settings, projectOverrides, configKind)
          : isPluginEnabledWith(entry, settings, projectOverrides, configKind);
      return explicitAllow ? [requested] : [];
    }

    const enabledKinds: VcsDriverKind[] = [];
    for (const [kind, entry] of entries.entries()) {
      if (isPluginEnabledWith(entry, settings, projectOverrides, configKind)) {
        enabledKinds.push(kind);
      }
    }

    const preferredDefault =
      projectOverrides?.defaultVcsPlugin !== undefined
        ? projectOverrides.defaultVcsPlugin
        : settings.defaultVcsPlugin;

    if (preferredDefault && enabledKinds.includes(preferredDefault)) {
      return [preferredDefault, ...enabledKinds.filter((k) => k !== preferredDefault)];
    }
    return enabledKinds;
  });

  const detectRaw = Effect.fn("VcsDriverRegistry.detect")(function* (input: VcsDriverResolveInput) {
    const candidateKinds = yield* orderedCandidateKinds(input);
    for (const kind of candidateKinds) {
      const handle = yield* detectSingleKind(input.cwd, kind);
      if (handle !== null) {
        return handle;
      }
    }
    return null;
  });

  const detectOrNone: VcsDriverRegistry["Service"]["detect"] = (input) =>
    detectRaw(input).pipe(
      Effect.catchTags({ VcsRepositoryDetectionError: () => Effect.succeed(null) }),
    );

  const resolve: VcsDriverRegistry["Service"]["resolve"] = Effect.fn("VcsDriverRegistry.resolve")(
    function* (input) {
      const detected = yield* detectRaw(input);
      if (detected) {
        return detected;
      }

      const requestedKind = input.requestedKind ?? "auto";
      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolve",
        kind: requestedKind === "auto" ? "unknown" : requestedKind,
        detail:
          requestedKind === "auto"
            ? `No enabled VCS repository was detected at ${input.cwd}.`
            : `No ${requestedKind} repository was detected at ${input.cwd} (or the "${requestedKind}" VCS plugin is disabled).`,
      });
    },
  );

  const listPlugins: VcsDriverRegistry["Service"]["listPlugins"] = Effect.fn(
    "VcsDriverRegistry.listPlugins",
  )(function* (cwd) {
    const settings = yield* readServerSettings;
    yield* refreshExternalPlugins(settings);
    const projectOverrides = yield* readProjectOverrides(cwd);
    const configKind = cwd
      ? yield* projectConfig.resolveKind({ cwd, requestedKind: "auto" })
      : ("auto" as const);
    return Array.from(entries.values()).map((entry) => ({
      kind: entry.definition.kind,
      definition: entry.definition,
      source: entry.source,
      enabled: isPluginEnabledWith(entry, settings, projectOverrides, configKind),
      ...(entry.moduleSpecifier ? { moduleSpecifier: entry.moduleSpecifier } : {}),
    }));
  });

  const metadataDirNames: VcsDriverRegistry["Service"]["metadataDirNames"] = Effect.gen(
    function* () {
      const settings = yield* readServerSettings;
      yield* refreshExternalPlugins(settings);
      const dirs = new Set<string>();
      for (const entry of entries.values()) {
        for (const dirName of entry.definition.metadataDirNames) {
          dirs.add(dirName);
        }
      }
      return Array.from(dirs);
    },
  );

  const resolveDefaultProvisioningKind: VcsDriverRegistry["Service"]["resolveDefaultProvisioningKind"] =
    Effect.fn("VcsDriverRegistry.resolveDefaultProvisioningKind")(function* (cwd) {
      const settings = yield* readServerSettings;
      yield* refreshExternalPlugins(settings);
      const projectOverrides = yield* readProjectOverrides(cwd);
      const configKind = cwd
        ? yield* projectConfig.resolveKind({ cwd, requestedKind: "auto" })
        : ("auto" as const);

      if (configKind !== "auto" && configKind !== "unknown" && entries.has(configKind)) {
        return configKind;
      }

      const preferred =
        projectOverrides?.defaultVcsPlugin !== undefined
          ? projectOverrides.defaultVcsPlugin
          : settings.defaultVcsPlugin;

      if (preferred) {
        const entry = entries.get(preferred);
        if (entry && isPluginEnabledWith(entry, settings, projectOverrides, configKind)) {
          return preferred;
        }
      }

      for (const [kind, entry] of entries.entries()) {
        if (isPluginEnabledWith(entry, settings, projectOverrides, configKind)) {
          return kind;
        }
      }

      return yield* new VcsUnsupportedOperationError({
        operation: "VcsDriverRegistry.resolveDefaultProvisioningKind",
        kind: "unknown",
        detail:
          "No VCS plugin is enabled. Enable Lore, Git, or a custom VCS plugin in Settings → Source Control.",
      });
    });

  const reloadExternalPlugins: VcsDriverRegistry["Service"]["reloadExternalPlugins"] = Effect.gen(
    function* () {
      const settings = yield* readServerSettings;
      yield* refreshExternalPlugins(settings, true);
      yield* Cache.invalidateAll(instanceCache);
      yield* Cache.invalidateAll(detectionCache);
    },
  );

  const invalidateCache: VcsDriverRegistry["Service"]["invalidateCache"] =
    Cache.invalidateAll(detectionCache);

  return VcsDriverRegistry.of({
    get,
    detect: detectOrNone,
    resolve,
    isEnabled,
    listPlugins,
    metadataDirNames,
    resolveDefaultProvisioningKind,
    reloadExternalPlugins,
    invalidateCache,
  });
});

export const layer = Layer.effect(VcsDriverRegistry, make).pipe(
  Layer.provide(VcsProjectConfig.layer),
  Layer.provide(Layer.suspend(() => ServerVcsHost.layer)),
);
