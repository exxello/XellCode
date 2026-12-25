import type { VcsCanonicalRepositoryIdentity } from "@t3tools/vcs-core/server/VcsDriver";

export type P4ZtagRecord = Record<string, string>;

/**
 * Parses `p4 -ztag` stdout into structured key/value records separated by blank lines.
 * Preserves multiline field values (such as changelist descriptions) whose continuation lines
 * do not start with `... `.
 */
export function parseP4Ztag(stdout: string): ReadonlyArray<P4ZtagRecord> {
  const records: Array<P4ZtagRecord> = [];
  let current: P4ZtagRecord | null = null;
  let lastKey: string | null = null;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.startsWith("... ")) {
      const rest = rawLine.slice(4);
      const spaceIdx = rest.indexOf(" ");
      const key = spaceIdx === -1 ? rest.trim() : rest.slice(0, spaceIdx).trim();
      const value = spaceIdx === -1 ? "" : rest.slice(spaceIdx + 1);
      if (key.length === 0) continue;
      if (current === null) {
        current = {};
      } else if (Object.hasOwn(current, key)) {
        // Some p4 commands omit blank lines between consecutive records.
        records.push(current);
        current = {};
      }
      current[key] = value;
      lastKey = key;
      continue;
    }

    if (rawLine.trim().length === 0) {
      if (current !== null && Object.keys(current).length > 0) {
        records.push(current);
      }
      current = null;
      lastKey = null;
      continue;
    }

    if (current !== null && lastKey !== null) {
      const prev = current[lastKey] ?? "";
      current[lastKey] = prev.length > 0 ? `${prev}\n${rawLine}` : rawLine;
    }
  }

  if (current !== null && Object.keys(current).length > 0) {
    records.push(current);
  }
  return records;
}

export interface P4Info {
  readonly userName: string | null;
  readonly clientName: string | null;
  readonly clientRoot: string | null;
  readonly clientStream: string | null;
  readonly serverAddress: string | null;
  readonly caseInsensitive: boolean;
}

export function parseP4Info(stdout: string): P4Info | null {
  const [record] = parseP4Ztag(stdout);
  if (!record) return null;
  const rawClient = record.clientName?.trim() ?? "";
  const clientName = rawClient.length > 0 && rawClient !== "*unknown*" ? rawClient : null;
  const rawRoot = record.clientRoot?.trim() ?? "";
  const clientRoot =
    rawRoot.length > 0 && rawRoot !== "null" && rawRoot !== "*unknown*" ? rawRoot : null;
  const rawStream = record.clientStream?.trim() ?? "";
  const clientStream = rawStream.length > 0 ? rawStream : null;
  const rawServer = record.serverAddress?.trim() ?? record.brokerAddress?.trim() ?? "";
  const serverAddress = rawServer.length > 0 ? rawServer : null;
  const rawUser = record.userName?.trim() ?? "";
  const userName = rawUser.length > 0 ? rawUser : null;
  const caseHandling = (record.caseHandling ?? "").trim().toLowerCase();
  return {
    userName,
    clientName,
    clientRoot,
    clientStream,
    serverAddress,
    caseInsensitive: caseHandling === "insensitive",
  };
}

export interface P4ClientSpec {
  readonly client: string | null;
  readonly root: string | null;
  readonly stream: string | null;
  readonly views: ReadonlyArray<string>;
}

export function parseP4ClientSpec(stdout: string): P4ClientSpec | null {
  const [record] = parseP4Ztag(stdout);
  if (!record) return null;
  const views: Array<string> = [];
  for (let i = 0; ; i++) {
    const entry = record[`View${i}`];
    if (entry === undefined) break;
    const trimmed = entry.trim();
    if (trimmed.length > 0) views.push(trimmed);
  }
  const client = record.Client?.trim() || null;
  const root = record.Root?.trim() || null;
  const stream = record.Stream?.trim() || null;
  return { client, root, stream, views };
}

/**
 * Strips transport prefixes (`ssl:`, `tcp:`, `ssl4:`, `tcp6:`, `p4://`) and lowercases the host
 * so two PCs pointing to the same Helix server via `ssl:P4.Studio:1666` vs `p4.studio:1666`
 * produce the exact same canonical server authority.
 */
export function normalizePerforceServerAddress(raw: string): string {
  let value = raw.trim();
  value = value.replace(/^(?:p4|perforce):\/\//i, "");
  value = value.replace(/^(?:ssl|tcp|ssl4|ssl6|tcp4|tcp6):/i, "");
  value = value.replace(/\/+$/, "");
  return value.toLowerCase();
}

/** Extracts the depot name from a Perforce depot or stream path (`//Game/Main` -> `Game`). */
export function extractDepotFromPath(depotOrStreamPath: string | null | undefined): string | null {
  if (!depotOrStreamPath) return null;
  const match = /^\/\/([^/\s]+)(?:\/|$)/.exec(depotOrStreamPath.trim());
  return match?.[1] ?? null;
}

/** Extracts a depot name from the first View mapping line (`//Game/Main/... //ws/...` -> `Game`). */
export function extractDepotFromViews(views: ReadonlyArray<string>): string | null {
  for (const view of views) {
    const trimmed = view.trim().replace(/^[-+&]/, "");
    const depot = extractDepotFromPath(trimmed);
    if (depot) return depot;
  }
  return null;
}

/** Maps a Perforce Streams depot (`//Depot`) to a cross-machine key independent of local workspace path or stream. */
export function buildPerforceCanonicalIdentity(input: {
  readonly serverAddress: string;
  readonly rootPath: string;
  readonly stream?: string | null;
  readonly depot?: string | null;
  readonly clientName?: string | null;
}): VcsCanonicalRepositoryIdentity {
  const server = normalizePerforceServerAddress(input.serverAddress);
  const depot =
    input.depot?.trim() ||
    extractDepotFromPath(input.stream) ||
    input.clientName?.trim() ||
    "depot";
  const depotLower = depot.toLowerCase();
  const canonicalKey = `perforce/${server}/${depotLower}`;
  const displayName = `//${depot}`;
  return {
    canonicalKey,
    remoteName: "perforce",
    remoteUrl: `p4://${server}/${depot}`,
    rootPath: input.rootPath,
    displayName,
    owner: server,
    name: depot,
  };
}

/**
 * Checks whether `cwd` resides inside `clientRoot`, normalizing Windows/POSIX separators and
 * honoring case-insensitivity on Windows or case-insensitive Helix servers.
 */
export function isPathWithinClientRoot(
  cwd: string,
  clientRoot: string,
  caseInsensitive: boolean,
): boolean {
  const normalize = (value: string) => {
    const slashed = value.replaceAll("\\", "/").replace(/\/+$/, "");
    return caseInsensitive || /^[a-zA-Z]:/.test(slashed) ? slashed.toLowerCase() : slashed;
  };
  const target = normalize(cwd);
  const root = normalize(clientRoot);
  if (root.length === 0) return false;
  return target === root || target.startsWith(`${root}/`);
}

/** Converts an absolute local path inside `clientRoot` into a repo-relative POSIX path. */
export function toRelativeRepoPath(
  localPath: string,
  clientRoot: string,
  caseInsensitive: boolean,
): string | null {
  const slashedLocal = localPath.replaceAll("\\", "/");
  const slashedRoot = clientRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  const cmpLocal =
    caseInsensitive || /^[a-zA-Z]:/.test(slashedLocal) ? slashedLocal.toLowerCase() : slashedLocal;
  const cmpRoot =
    caseInsensitive || /^[a-zA-Z]:/.test(slashedRoot) ? slashedRoot.toLowerCase() : slashedRoot;
  if (cmpLocal === cmpRoot) return "";
  if (!cmpLocal.startsWith(`${cmpRoot}/`)) return null;
  return slashedLocal.slice(slashedRoot.length + 1);
}

export interface P4OpenedFile {
  readonly depotFile: string;
  readonly clientFile: string | null;
  readonly localPath: string | null;
  readonly action: string;
  readonly change: string;
  readonly rev: string | null;
  readonly user: string | null;
  readonly client: string | null;
  readonly ourLock: boolean;
  readonly otherLock: boolean;
  readonly otherLockOwner: string | null;
}

export function parseP4Opened(stdout: string): ReadonlyArray<P4OpenedFile> {
  return parseP4Ztag(stdout).flatMap((record) => {
    const depotFile = record.depotFile?.trim();
    if (!depotFile) return [];
    const clientFile = record.clientFile?.trim() || null;
    const localPath = record.path?.trim() || null;
    const action = record.action?.trim() || "edit";
    const change = record.change?.trim() || "default";
    const rev = record.rev?.trim() || record.haveRev?.trim() || null;
    const user = record.user?.trim() || null;
    const client = record.client?.trim() || null;
    const ourLock = record.ourLock !== undefined;
    const otherLock = record.otherLock !== undefined || record.otherLock0 !== undefined;
    const otherLockOwner = record.otherLock0?.trim() || record.otherOpen0?.trim() || null;
    return [
      {
        depotFile,
        clientFile,
        localPath,
        action,
        change,
        rev,
        user,
        client,
        ourLock,
        otherLock,
        otherLockOwner,
      },
    ];
  });
}

export interface P4StatusEntry {
  readonly depotFile: string | null;
  readonly clientFile: string | null;
  readonly action: string;
}

export function parseP4Status(stdout: string): ReadonlyArray<P4StatusEntry> {
  return parseP4Ztag(stdout).flatMap((record) => {
    const action = record.action?.trim();
    const clientFile = record.clientFile?.trim() || record.path?.trim() || null;
    const depotFile = record.depotFile?.trim() || null;
    if (!action || (!clientFile && !depotFile)) return [];
    return [{ depotFile, clientFile, action }];
  });
}

export interface P4StreamRecord {
  readonly stream: string;
  readonly name: string;
  readonly parent: string | null;
  readonly type: string;
  readonly desc: string;
}

export function parseP4Streams(stdout: string): ReadonlyArray<P4StreamRecord> {
  return parseP4Ztag(stdout).flatMap((record) => {
    const stream = record.Stream?.trim();
    if (!stream) return [];
    const rawParent = record.Parent?.trim() ?? "";
    const parent = rawParent.length > 0 && rawParent !== "none" ? rawParent : null;
    return [
      {
        stream,
        name: record.Name?.trim() || stream.split("/").at(-1) || stream,
        parent,
        type: record.Type?.trim().toLowerCase() || "development",
        desc: record.desc?.trim() ?? "",
      },
    ];
  });
}

export interface P4ChangeRecord {
  readonly change: string;
  readonly timeEpochSec: number;
  readonly user: string;
  readonly client: string;
  readonly status: string;
  readonly desc: string;
}

export function parseP4Changes(stdout: string): ReadonlyArray<P4ChangeRecord> {
  return parseP4Ztag(stdout).flatMap((record) => {
    const change = record.change?.trim();
    if (!change) return [];
    const parsedTime = Number(record.time ?? "0");
    return [
      {
        change,
        timeEpochSec: Number.isFinite(parsedTime) ? parsedTime : 0,
        user: record.user?.trim() || "unknown",
        client: record.client?.trim() || "",
        status: record.status?.trim() || "submitted",
        desc: record.desc?.trim() || "",
      },
    ];
  });
}

export interface P4DiffFileSummary {
  readonly depotFile: string | null;
  readonly localPath: string;
  readonly insertions: number;
  readonly deletions: number;
  readonly patch: string;
}

/**
 * Parses `p4 diff -du` output (`==== //depot/file#rev - /local/path ====`) into per-file
 * insertion/deletion counts and normalized unified diff patches.
 */
export function parseP4UnifiedDiff(stdout: string): ReadonlyArray<P4DiffFileSummary> {
  const results: Array<P4DiffFileSummary> = [];
  const headerRe = /^====\s+(\/\/[^\s#]+)(?:#\S+)?\s+-\s+(.+?)\s+====(?:\s*\([^)]*\))?$/;

  let currentDepot: string | null = null;
  let currentLocal: string | null = null;
  let lines: Array<string> = [];
  let insertions = 0;
  let deletions = 0;

  const flush = () => {
    if (currentLocal === null) return;
    results.push({
      depotFile: currentDepot,
      localPath: currentLocal,
      insertions,
      deletions,
      patch: lines.join("\n"),
    });
  };

  for (const line of stdout.split(/\r?\n/)) {
    const header = headerRe.exec(line);
    if (header) {
      flush();
      currentDepot = header[1] ?? null;
      currentLocal = (header[2] ?? "").trim();
      lines = [line];
      insertions = 0;
      deletions = 0;
      continue;
    }
    if (currentLocal === null) continue;
    lines.push(line);
    if (line.startsWith("+") && !line.startsWith("+++")) {
      insertions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }
  flush();
  return results;
}

/** Extracts changelist number from `p4 change -i` or `p4 submit` output (`Change 12345 created.`). */
export function parseChangelistNumber(output: string): string | null {
  const match = /\bChange\s+(\d+)\s+(?:created|updated|submitted|renamed)/i.exec(output);
  if (match?.[1]) return match[1];
  const submitted = /\bSubmitting change\s+(\d+)\b/i.exec(output);
  return submitted?.[1] ?? null;
}

/** Formats a `p4 change -i` form specification for creating a numbered pending changelist. */
export function formatPendingChangelistSpec(input: {
  readonly description: string;
  readonly client?: string | null;
  readonly user?: string | null;
  readonly files?: ReadonlyArray<string>;
}): string {
  const indentedDescription = input.description
    .trim()
    .split(/\r?\n/)
    .map((line) => `\t${line}`)
    .join("\n");
  const lines = [
    "Change:\tnew",
    ...(input.client ? [`Client:\t${input.client}`] : []),
    ...(input.user ? [`User:\t${input.user}`] : []),
    "Status:\tnew",
    "Description:",
    indentedDescription || "\tPending changes",
  ];
  if (input.files && input.files.length > 0) {
    lines.push("Files:");
    for (const file of input.files) {
      lines.push(`\t${file}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Resolves a stream name or short name (`dev-ai` -> `//Depot/dev-ai`) relative to the current stream. */
export function resolvePerforceStreamPath(
  requestedRef: string,
  currentStream: string | null,
  depotHint: string | null,
): string {
  const trimmed = requestedRef.trim();
  if (trimmed.startsWith("//")) return trimmed;
  const depot = depotHint ?? extractDepotFromPath(currentStream);
  if (!depot) return trimmed;
  const cleanName = trimmed.replace(/^\/+/, "");
  return `//${depot}/${cleanName}`;
}
