/** Shown to users when a Git command fails because another process holds the index lock. */
export const GIT_INDEX_LOCKED_DETAIL =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";

export const CHECKPOINT_CAPTURE_OPERATION = "GitVcsDriver.checkpoints.captureCheckpoint";

export const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;

export const parseGitfileTarget = (contents: string): string | undefined => {
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return undefined;
  const target = contents.slice(prefix.length).replace(/[\r\n]+$/u, "");
  return target === "" ? undefined : target;
};

const gitConfigEntriesEnv = (
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  if (entries.length === 0) return {};
  const isWin = platform === "win32";
  let countKey: string | undefined;
  let extraCountKeys: string[] | undefined;
  for (const name in env) {
    if (isWin ? name.toUpperCase() === "GIT_CONFIG_COUNT" : name === "GIT_CONFIG_COUNT") {
      if (countKey !== undefined) {
        extraCountKeys ??= [countKey];
        extraCountKeys.push(name);
      }
      countKey = name;
    }
  }
  const resolvedCountKey = countKey ?? "GIT_CONFIG_COUNT";
  const inherited = countKey === undefined ? undefined : env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  const count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  const nextCount = String(count + entries.length);
  const result: NodeJS.ProcessEnv = {};
  if (extraCountKeys !== undefined) {
    for (const name of extraCountKeys) {
      result[name] = nextCount;
    }
  } else {
    result[resolvedCountKey] = nextCount;
  }
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    result[`GIT_CONFIG_KEY_${count + i}`] = key;
    result[`GIT_CONFIG_VALUE_${count + i}`] = value;
  }
  return result;
};

export const gitConfigEnv = (
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => gitConfigEntriesEnv(env, [[key, value]], platform);

export const explicitBareRepositoryEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEnv(env, "safe.bareRepository", "explicit", platform);

const SERVER_GIT_CONFIG = [
  ["safe.bareRepository", "explicit"],
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
  ["fetch.hideRefs", "worktrees"],
] as const;

export const serverGitConfigEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEntriesEnv(env, SERVER_GIT_CONFIG, platform);

export const ceilingDirectoriesEnv = (
  env: NodeJS.ProcessEnv,
  ceiling: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const inherited = env.GIT_CEILING_DIRECTORIES;
  return {
    GIT_CEILING_DIRECTORIES: inherited
      ? `${ceiling}${platform === "win32" ? ";" : ":"}${inherited}`
      : ceiling,
  };
};

const REPOSITORY_SELECTORS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

export const unsetInheritedRepositoryEnv = (
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  const isWin = platform === "win32";
  const result: NodeJS.ProcessEnv = {};
  for (const name in inherited) {
    if (REPOSITORY_SELECTORS.has(isWin ? name.toUpperCase() : name)) {
      result[name] = undefined;
    }
  }
  return result;
};

const MOUNT_FIELD_ESCAPE = /\\([0-7]{3})/g;
const WINDOWS_ROOT = /^(?:[A-Za-z]:|\\\\[^\\]+\\[^\\]+)\\?$/;

const unescapeMountField = (field: string) =>
  field.replace(MOUNT_FIELD_ESCAPE, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

const normalizeWindowsPath = (path: string) =>
  (/^[a-z]:/.test(path) ? path[0]!.toUpperCase() + path.slice(1) : path).replace(/\\$/, "");

export function windowsMountFor(
  mountInfo: string,
  dir: string,
): { readonly mountPoint: string; readonly windowsRoot: string } | undefined {
  let deepest: { mountPoint: string; windowsRoot: string | undefined } | undefined;
  for (const line of mountInfo.split("\n")) {
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const mountPoint = unescapeMountField(fields[4] ?? "");
    const contains =
      mountPoint === "/" ||
      dir === mountPoint ||
      dir.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`);
    if (!contains || (deepest !== undefined && deepest.mountPoint.length > mountPoint.length)) {
      continue;
    }
    const options = (fields[separator + 3] ?? "").split(/[,;]/);
    const source = options.includes("aname=drvfs")
      ? options.find((option) => option.startsWith("path="))?.slice("path=".length)
      : fields[separator + 1] === "drvfs"
        ? unescapeMountField(fields[separator + 2] ?? "")
        : undefined;
    const root = unescapeMountField(fields[3] ?? "/")
      .split("/")
      .filter(Boolean);
    deepest = {
      mountPoint,
      windowsRoot:
        source !== undefined && WINDOWS_ROOT.test(source)
          ? [normalizeWindowsPath(source), ...root].join("\\")
          : undefined,
    };
  }
  return deepest?.windowsRoot === undefined
    ? undefined
    : { mountPoint: deepest.mountPoint, windowsRoot: deepest.windowsRoot };
}
