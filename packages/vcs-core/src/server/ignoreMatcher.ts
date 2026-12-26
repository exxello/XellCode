// oxlint-disable effecttsgo/node-builtin-import -- fast recursive workspace walk uses Dirents from fs/promises
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export interface IgnoreRule {
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly anchored: boolean;
  readonly regex: RegExp;
}

function escapeRegexChar(ch: string): string {
  return /[\\^$+?.()|[\]{}]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end !== -1) {
        const cls = pattern.slice(i + 1, end).replace(/^!/, "^");
        out += `[${cls}]`;
        i = end + 1;
        continue;
      }
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
}

export const DEFAULT_CHECKPOINT_IGNORED_DIR_NAMES: ReadonlyArray<string> = [
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "Binaries",
  "Intermediate",
  "DerivedDataCache",
  "Saved",
  ".vs",
  ".idea",
  "__pycache__",
  ".venv",
  "venv",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
];

export function parseIgnoreFile(content: string): ReadonlyArray<IgnoreRule> {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    // Perforce .p4ignore files on Windows commonly use backslash separators.
    let pattern = trimmed.replaceAll("\\", "/");
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    }
    if (pattern.length === 0) continue;

    let directoryOnly = false;
    if (pattern.endsWith("/")) {
      directoryOnly = true;
      pattern = pattern.replace(/\/+$/, "");
    }
    if (pattern.length === 0) continue;

    let anchored = false;
    if (pattern.startsWith("/")) {
      anchored = true;
      pattern = pattern.slice(1);
    } else if (pattern.includes("/")) {
      anchored = true;
    }

    const body = globToRegexSource(pattern);
    const regex = anchored
      ? new RegExp(`^${body}(?:/.*)?$`)
      : new RegExp(`(?:^|/)${body}(?:/.*)?$`);

    rules.push({ negated, directoryOnly, anchored, regex });
  }
  return rules;
}

export function isPathIgnored(
  relativePosixPath: string,
  isDirectory: boolean,
  rules: ReadonlyArray<IgnoreRule>,
): boolean {
  const normalized = relativePosixPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (normalized.length === 0) return false;
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) {
      // A directory-only rule still ignores files nested inside that directory.
      const slashIndex = normalized.lastIndexOf("/");
      if (slashIndex === -1) continue;
      const parentPath = normalized.slice(0, slashIndex);
      if (rule.regex.test(parentPath)) {
        ignored = !rule.negated;
      }
      continue;
    }
    if (rule.regex.test(normalized)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export async function loadIgnoreRulesForRoot(
  rootDir: string,
  ignoreFileNames: ReadonlyArray<string>,
): Promise<ReadonlyArray<IgnoreRule>> {
  const rules: IgnoreRule[] = [];
  for (const fileName of ignoreFileNames) {
    try {
      const content = await NodeFSP.readFile(NodePath.join(rootDir, fileName), "utf8");
      rules.push(...parseIgnoreFile(content));
    } catch {
      // Missing or unreadable ignore file is normal.
    }
  }
  return rules;
}

export interface WalkWorkspaceFilesOptions {
  readonly rootDir: string;
  readonly metadataDirNames: ReadonlyArray<string>;
  readonly ignoreFileNames: ReadonlyArray<string>;
  readonly defaultIgnoredDirNames?: ReadonlyArray<string>;
  readonly excludePaths?: ReadonlyArray<string>;
  readonly maxFiles?: number;
  readonly signal?: AbortSignal;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw signal.reason ?? new Error("Workspace walk aborted.");
}

export async function walkWorkspaceFiles(
  options: WalkWorkspaceFilesOptions,
): Promise<{ readonly paths: string[]; readonly truncated: boolean }> {
  throwIfAborted(options.signal);
  const maxFiles = options.maxFiles ?? 100_000;
  const metadataSet = new Set(options.metadataDirNames);
  const ignoredDirSet = new Set(options.defaultIgnoredDirNames ?? []);
  const excludePrefixes = (options.excludePaths ?? [])
    .map((p) => p.replaceAll("\\", "/").replace(/^\/+|\/+$/g, ""))
    .filter((p) => p.length > 0);
  const rules = await loadIgnoreRulesForRoot(options.rootDir, options.ignoreFileNames);
  throwIfAborted(options.signal);
  const paths: string[] = [];
  let truncated = false;

  const isExcluded = (relPosix: string): boolean =>
    excludePrefixes.some((prefix) => relPosix === prefix || relPosix.startsWith(`${prefix}/`));

  const visit = async (dir: string, relPrefix: string): Promise<void> => {
    throwIfAborted(options.signal);
    if (truncated) return;
    let entries;
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    throwIfAborted(options.signal);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      throwIfAborted(options.signal);
      if (truncated) return;
      if (metadataSet.has(entry.name)) continue;
      const isDir = entry.isDirectory();
      if (isDir && ignoredDirSet.has(entry.name)) continue;
      const relPosix = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (isExcluded(relPosix)) continue;
      if (isPathIgnored(relPosix, isDir, rules)) continue;
      if (isDir) {
        await visit(NodePath.join(dir, entry.name), relPosix);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (paths.length >= maxFiles) {
          truncated = true;
          return;
        }
        paths.push(relPosix);
      }
    }
  };

  await visit(options.rootDir, "");
  return { paths, truncated };
}
