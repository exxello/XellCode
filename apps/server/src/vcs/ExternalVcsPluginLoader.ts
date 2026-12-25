// oxlint-disable effecttsgo/node-builtin-import -- scans plugin directory with Dirent entries and resolves ESM file URLs
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { validateVcsPlugin, type VcsPlugin } from "@t3tools/vcs-core/server/plugin";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

class ExternalVcsPluginImportError extends Schema.TaggedError<ExternalVcsPluginImportError>()(
  "ExternalVcsPluginImportError",
  {
    moduleSpecifier: Schema.String,
    detail: Schema.String,
  },
) {}

export interface LoadedExternalVcsPlugin {
  readonly plugin: VcsPlugin;
  readonly moduleSpecifier: string;
}

const PLUGIN_FILE_EXTENSIONS = new Set([".mjs", ".js", ".cjs"]);

async function discoverDirectoryPluginSpecifiers(pluginsDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await NodeFSP.readdir(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const specifiers: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = NodePath.join(pluginsDir, entry.name);
    if (entry.isFile() && PLUGIN_FILE_EXTENSIONS.has(NodePath.extname(entry.name))) {
      specifiers.push(fullPath);
      continue;
    }
    if (entry.isDirectory()) {
      const pkgPath = NodePath.join(fullPath, "package.json");
      let resolvedEntry: string | null = null;
      try {
        const rawPkg = await NodeFSP.readFile(pkgPath, "utf8");
        const parsed = JSON.parse(rawPkg) as { main?: string; module?: string };
        const candidate = parsed.module ?? parsed.main;
        if (typeof candidate === "string" && candidate.trim().length > 0) {
          resolvedEntry = NodePath.resolve(fullPath, candidate);
        }
      } catch {
        // Fall through to index.* lookup.
      }
      if (!resolvedEntry) {
        for (const indexName of ["index.mjs", "index.js", "index.cjs"]) {
          const candidate = NodePath.join(fullPath, indexName);
          try {
            const stat = await NodeFSP.stat(candidate);
            if (stat.isFile()) {
              resolvedEntry = candidate;
              break;
            }
          } catch {
            // Try next candidate.
          }
        }
      }
      if (resolvedEntry) {
        specifiers.push(resolvedEntry);
      }
    }
  }

  return specifiers.toSorted((a, b) => a.localeCompare(b));
}

function toImportSpecifier(specifier: string, baseDir: string): string {
  const trimmed = specifier.trim();
  if (trimmed.startsWith("file://")) return trimmed;
  if (NodePath.isAbsolute(trimmed)) {
    return NodeURL.pathToFileURL(trimmed).href;
  }
  if (trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return NodeURL.pathToFileURL(NodePath.resolve(baseDir, trimmed)).href;
  }
  return trimmed;
}

/**
 * Loads and validates external VCS plugins from `<stateDir>/plugins/vcs/`
 * and configured `vcsPluginModules`. Invalid or failing modules are logged
 * and skipped so a broken external plugin never prevents server startup.
 */
export const loadExternalVcsPlugins = Effect.fn("ExternalVcsPluginLoader.load")(function* (input: {
  readonly stateDir: string;
  readonly configuredModules: ReadonlyArray<string>;
}) {
  const pluginsDir = NodePath.join(input.stateDir, "plugins", "vcs");
  const discovered = yield* Effect.promise(() => discoverDirectoryPluginSpecifiers(pluginsDir));

  const seen = new Set<string>();
  const specifiers: string[] = [];
  for (const raw of [...discovered, ...input.configuredModules]) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    specifiers.push(trimmed);
  }

  const loaded: LoadedExternalVcsPlugin[] = [];
  for (const rawSpecifier of specifiers) {
    const importTarget = toImportSpecifier(rawSpecifier, input.stateDir);
    const mod = yield* Effect.tryPromise({
      try: () => import(/* @vite-ignore */ importTarget) as Promise<unknown>,
      catch: (cause) =>
        new ExternalVcsPluginImportError({
          moduleSpecifier: rawSpecifier,
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Failed to load external VCS plugin module", {
          moduleSpecifier: error.moduleSpecifier,
          cause: error.detail,
        }).pipe(Effect.as(null)),
      ),
    );
    if (mod === null) continue;

    const validated = validateVcsPlugin(mod);
    if (!validated) {
      yield* Effect.logWarning("External VCS plugin module failed contract validation", {
        moduleSpecifier: rawSpecifier,
      });
      continue;
    }

    loaded.push({
      plugin: validated,
      moduleSpecifier: rawSpecifier,
    });
  }

  return loaded as ReadonlyArray<LoadedExternalVcsPlugin>;
});
