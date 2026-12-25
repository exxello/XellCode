import type { VcsFileLockInfo } from "@t3tools/contracts/vcs";

export interface LoreJsonEvent {
  readonly tagName: string;
  readonly data: Record<string, unknown>;
}

export interface LoreStatusRevision {
  readonly repository: string | null;
  readonly branch: string | null;
  readonly branchName: string | null;
  readonly revision: string | null;
  readonly revisionNumber: number | null;
  readonly revisionStaged: string | null;
  readonly revisionMerged: string | null;
  readonly revisionLocal: string | null;
  readonly revisionLocalNumber: number | null;
  readonly revisionRemote: string | null;
  readonly revisionRemoteNumber: number | null;
  readonly isLocalAhead: boolean;
  readonly isRemoteAhead: boolean;
  readonly remoteAvailable: boolean;
  readonly remoteAuthorized: boolean;
  readonly remoteBranchExist: boolean;
  readonly remoteUnauthenticated: boolean;
}

export interface LoreStatusFile {
  readonly path: string;
  readonly size: number | null;
  readonly action: string;
  readonly type: string | null;
  readonly staged: boolean;
  readonly merged: boolean;
  readonly conflicted: boolean;
}

export interface LoreStatusSummary {
  readonly adds: number;
  readonly deletes: number;
  readonly modifies: number;
  readonly moves: number;
  readonly copies: number;
}

export interface LoreParsedStatus {
  readonly revision: LoreStatusRevision | null;
  readonly files: ReadonlyArray<LoreStatusFile>;
  readonly summary: LoreStatusSummary;
}

export interface LoreBranchEntry {
  readonly name: string;
  readonly location: "local" | "remote";
  readonly isCurrent: boolean;
}

export interface LoreBranchInfo {
  readonly id: string | null;
  readonly name: string | null;
  readonly category: string | null;
  readonly latest: string | null;
  readonly latestRemote: string | null;
  readonly parent: string | null;
  readonly branchPoint: string | null;
  readonly creator: string | null;
  readonly created: string | null;
  readonly archived: boolean;
}

export interface LoreCommitEvent {
  readonly repository: string | null;
  readonly branch: string | null;
  readonly revision: string | null;
  readonly revisionNumber: number | null;
  readonly parent: string | null;
  readonly parentOther: string | null;
}

export interface LoreInstanceEntry {
  readonly instanceId: string | null;
  readonly path: string;
  readonly branchName: string | null;
  readonly branch: string | null;
  readonly revision: string | null;
  readonly stale: boolean;
  readonly vfsType: string | null;
  readonly mountState: string | null;
}

export interface LoreFileDiffEntry {
  readonly path: string;
  readonly patch: string;
  readonly action: string | null;
  readonly insertions: number;
  readonly deletions: number;
}

export interface LoreHistoryEntry {
  readonly sha: string;
  readonly shortSha: string;
  readonly revisionNumber: number | null;
  readonly subject: string;
  readonly body: string;
  readonly authorName: string | null;
  readonly committedAt: string | null;
  readonly parents: ReadonlyArray<string>;
}

export interface LoreRemoteEntry {
  readonly name: string;
  readonly url: string;
}

export function isZeroLoreHash(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  return trimmed.length === 0 || /^0+$/.test(trimmed);
}

export function nonZeroLoreHash(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 || /^0+$/.test(trimmed) ? null : trimmed;
}

export function toBoolFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "true" || normalized === "1" || normalized === "yes";
  }
  return false;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Parses NDJSON output emitted by `lore --json`.
 * Non-JSON lines (e.g. warnings written to stdout) are safely ignored.
 */
export function parseLoreEvents(stdout: string): ReadonlyArray<LoreJsonEvent> {
  const events: LoreJsonEvent[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      const record = asRecord(parsed);
      if (!record || typeof record.tagName !== "string") continue;
      const data = asRecord(record.data) ?? {};
      events.push({ tagName: record.tagName, data });
    } catch {
      // Ignore malformed lines rather than crashing on mixed CLI output.
    }
  }
  return events;
}

export function parseLoreCompleteError(events: ReadonlyArray<LoreJsonEvent>): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.tagName !== "complete") continue;
    const status = asNumber(event.data.status);
    if (status !== null && status !== 0) {
      return (
        asString(event.data.error) ??
        asString(event.data.message) ??
        `Lore command failed with status ${status}`
      );
    }
  }
  return null;
}

export function parseLoreStatus(events: ReadonlyArray<LoreJsonEvent>): LoreParsedStatus {
  let revision: LoreStatusRevision | null = null;
  const files: LoreStatusFile[] = [];
  let summary: LoreStatusSummary = { adds: 0, deletes: 0, modifies: 0, moves: 0, copies: 0 };

  for (const event of events) {
    if (event.tagName === "repositoryStatusRevision") {
      const d = event.data;
      revision = {
        repository: nonZeroLoreHash(d.repository) ?? asString(d.repository),
        branch: nonZeroLoreHash(d.branch) ?? asString(d.branch),
        branchName: asString(d.branchName) ?? asString(d.branch),
        revision: nonZeroLoreHash(d.revision),
        revisionNumber: asNumber(d.revisionNumber),
        revisionStaged: nonZeroLoreHash(d.revisionStaged),
        revisionMerged: nonZeroLoreHash(d.revisionMerged),
        revisionLocal: nonZeroLoreHash(d.revisionLocal),
        revisionLocalNumber: asNumber(d.revisionLocalNumber),
        revisionRemote: nonZeroLoreHash(d.revisionRemote),
        revisionRemoteNumber: asNumber(d.revisionRemoteNumber),
        isLocalAhead: toBoolFlag(d.isLocalAhead),
        isRemoteAhead: toBoolFlag(d.isRemoteAhead),
        remoteAvailable: toBoolFlag(d.remoteAvailable),
        remoteAuthorized: toBoolFlag(d.remoteAuthorized),
        remoteBranchExist: toBoolFlag(d.remoteBranchExist),
        remoteUnauthenticated: toBoolFlag(d.remoteUnauthenticated),
      };
    } else if (event.tagName === "repositoryStatusFile") {
      const d = event.data;
      const filePath = asString(d.path);
      if (!filePath) continue;
      files.push({
        path: filePath.replace(/\\/g, "/"),
        size: asNumber(d.size),
        action: asString(d.action) ?? "modify",
        type: asString(d.type),
        staged: toBoolFlag(d.flagStaged ?? d.staged),
        merged: toBoolFlag(d.flagMerged ?? d.merged),
        conflicted: toBoolFlag(d.flagConflicted ?? d.conflicted),
      });
    } else if (event.tagName === "repositoryStatusSummary") {
      const d = event.data;
      summary = {
        adds: asNumber(d.adds) ?? 0,
        deletes: asNumber(d.deletes) ?? 0,
        modifies: asNumber(d.modifies) ?? 0,
        moves: asNumber(d.moves) ?? 0,
        copies: asNumber(d.copies) ?? 0,
      };
    }
  }

  return { revision, files, summary };
}

export function parseLoreBranches(
  events: ReadonlyArray<LoreJsonEvent>,
): ReadonlyArray<LoreBranchEntry> {
  const entries: LoreBranchEntry[] = [];
  for (const event of events) {
    if (event.tagName !== "branchListEntry") continue;
    const name = asString(event.data.name);
    if (!name) continue;
    const rawLocation = (asString(event.data.location) ?? "local").toLowerCase();
    entries.push({
      name,
      location: rawLocation === "remote" ? "remote" : "local",
      isCurrent: toBoolFlag(event.data.isCurrent),
    });
  }
  return entries;
}

export function parseLoreBranchInfo(events: ReadonlyArray<LoreJsonEvent>): LoreBranchInfo | null {
  for (const event of events) {
    if (event.tagName !== "branchInfo") continue;
    const d = event.data;
    return {
      id: nonZeroLoreHash(d.id) ?? asString(d.id),
      name: asString(d.name),
      category: asString(d.category),
      latest: nonZeroLoreHash(d.latest),
      latestRemote: nonZeroLoreHash(d.latestRemote),
      parent: asString(d.parent),
      branchPoint: nonZeroLoreHash(d.branchPoint),
      creator: asString(d.creator),
      created: asString(d.created),
      archived: toBoolFlag(d.archived),
    };
  }
  return null;
}

export function parseLoreCommitResult(
  events: ReadonlyArray<LoreJsonEvent>,
): LoreCommitEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.tagName !== "revisionCommitRevision") continue;
    const d = event.data;
    return {
      repository: nonZeroLoreHash(d.repository) ?? asString(d.repository),
      branch: nonZeroLoreHash(d.branch) ?? asString(d.branch),
      revision: nonZeroLoreHash(d.revision),
      revisionNumber: asNumber(d.revisionNumber),
      parent: nonZeroLoreHash(d.parent),
      parentOther: nonZeroLoreHash(d.parentOther),
    };
  }
  return null;
}

export function parseLoreInstances(
  events: ReadonlyArray<LoreJsonEvent>,
): ReadonlyArray<LoreInstanceEntry> {
  const entries: LoreInstanceEntry[] = [];
  for (const event of events) {
    if (event.tagName !== "repositoryInstance") continue;
    const d = event.data;
    const instancePath = asString(d.path);
    if (!instancePath) continue;
    entries.push({
      instanceId: asString(d.instanceId) ?? asString(d.id),
      path: instancePath,
      branchName: asString(d.branchName),
      branch: nonZeroLoreHash(d.branch) ?? asString(d.branch),
      revision: nonZeroLoreHash(d.revision),
      stale: toBoolFlag(d.stale),
      vfsType: asString(d.vfsType),
      mountState: asString(d.mountState),
    });
  }
  return entries;
}

export function countUnifiedPatchStats(patch: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) insertions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { insertions, deletions };
}

export function parseLoreFileDiffs(
  events: ReadonlyArray<LoreJsonEvent>,
): ReadonlyArray<LoreFileDiffEntry> {
  const diffs: LoreFileDiffEntry[] = [];
  for (const event of events) {
    if (event.tagName !== "fileDiff") continue;
    const d = event.data;
    const filePath = asString(d.path);
    if (!filePath) continue;
    const patch = typeof d.patch === "string" ? d.patch : "";
    const stats = countUnifiedPatchStats(patch);
    diffs.push({
      path: filePath.replace(/\\/g, "/"),
      patch,
      action: asString(d.action),
      insertions: stats.insertions,
      deletions: stats.deletions,
    });
  }
  return diffs;
}

function extractMetadataValue(data: Record<string, unknown>): string | null {
  if (typeof data.value === "string") return data.value;
  const valRecord = asRecord(data.value);
  if (valRecord) {
    if (typeof valRecord.data === "string") return valRecord.data;
    if (typeof valRecord.value === "string") return valRecord.value;
    if (typeof valRecord.text === "string") return valRecord.text;
  }
  if (typeof data.data === "string") return data.data;
  return null;
}

export function parseLoreHistory(
  events: ReadonlyArray<LoreJsonEvent>,
): ReadonlyArray<LoreHistoryEntry> {
  interface MutableEntry {
    sha: string;
    revisionNumber: number | null;
    message: string;
    authorName: string | null;
    committedAt: string | null;
    parents: string[];
  }

  const entries: MutableEntry[] = [];
  let current: MutableEntry | null = null;

  for (const event of events) {
    if (
      event.tagName === "revisionHistoryEntry" ||
      event.tagName === "revisionInfo" ||
      event.tagName === "historyRevision"
    ) {
      const d = event.data;
      const sha =
        nonZeroLoreHash(d.signature) ??
        nonZeroLoreHash(d.revision) ??
        nonZeroLoreHash(d.id) ??
        asString(d.signature) ??
        asString(d.revision);
      if (!sha) continue;
      const parents: string[] = [];
      if (Array.isArray(d.parents)) {
        for (const p of d.parents) {
          const valid = nonZeroLoreHash(p);
          if (valid) parents.push(valid);
        }
      } else {
        const p1 = nonZeroLoreHash(d.parent);
        if (p1) parents.push(p1);
        const p2 = nonZeroLoreHash(d.parentOther);
        if (p2) parents.push(p2);
      }
      current = {
        sha,
        revisionNumber: asNumber(d.number ?? d.revisionNumber),
        message: asString(d.message) ?? "",
        authorName: asString(d.author) ?? asString(d.committer) ?? asString(d.creator),
        committedAt: asString(d.timestamp) ?? asString(d.committedAt) ?? asString(d.created),
        parents,
      };
      entries.push(current);
    } else if (event.tagName === "metadata" && current !== null) {
      const key = (asString(event.data.key) ?? "").toLowerCase();
      const val = extractMetadataValue(event.data);
      if (!val) continue;
      if (key === "message" || key === "commit.message" || key === "description") {
        current.message = val;
      } else if (key === "author" || key === "committer" || key === "user" || key === "creator") {
        current.authorName = val;
      } else if (key === "timestamp" || key === "date" || key === "created") {
        current.committedAt = val;
      }
    }
  }

  return entries.map((entry) => {
    const lines = entry.message.trim().split(/\r?\n/);
    const subject =
      lines[0]?.trim() ||
      (entry.revisionNumber !== null
        ? `Revision #${entry.revisionNumber}`
        : entry.sha.slice(0, 12));
    const body = lines.slice(1).join("\n").trim();
    return {
      sha: entry.sha,
      shortSha: entry.sha.slice(0, 12),
      revisionNumber: entry.revisionNumber,
      subject,
      body,
      authorName: entry.authorName,
      committedAt: entry.committedAt,
      parents: entry.parents,
    };
  });
}

export function parseLoreLocks(
  events: ReadonlyArray<LoreJsonEvent>,
): ReadonlyArray<VcsFileLockInfo> {
  const locks: VcsFileLockInfo[] = [];
  for (const event of events) {
    const tag = event.tagName.toLowerCase();
    if (!tag.includes("lock")) continue;
    const d = event.data;
    const filePath = asString(d.path) ?? asString(d.file) ?? asString(d.filePath);
    if (!filePath) continue;
    const owner = asString(d.owner) ?? asString(d.user) ?? asString(d.holder) ?? null;
    const branch = asString(d.branch) ?? asString(d.branchName) ?? null;
    const acquiredAt =
      asString(d.acquiredAt) ?? asString(d.created) ?? asString(d.timestamp) ?? null;
    const expiresAt = asString(d.expiresAt) ?? asString(d.expires) ?? null;
    locks.push({
      path: filePath.replace(/\\/g, "/"),
      owner,
      ...(branch !== null ? { branch } : {}),
      ...(acquiredAt !== null ? { acquiredAt } : {}),
      ...(expiresAt !== null ? { expiresAt } : {}),
    });
  }
  return locks;
}

/**
 * Lightweight parser for `.lore/config.toml` remote definitions.
 * Handles `[remote]`, `[remote.<name>]`, `[remotes.<name>]`, and top-level `remote_url`/`url`.
 */
export function parseLoreConfigRemotes(tomlContent: string): ReadonlyArray<LoreRemoteEntry> {
  const remotes = new Map<string, string>();
  let currentSection = "";

  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(stripped);
    if (sectionMatch) {
      currentSection = sectionMatch[1]!.trim();
      continue;
    }

    const kvMatch = /^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(stripped);
    if (!kvMatch) continue;
    const key = kvMatch[1]!.toLowerCase();
    const value = (kvMatch[2] ?? kvMatch[3] ?? "").trim();
    if (!value) continue;

    if (
      (currentSection === "remote" || currentSection === "server") &&
      (key === "url" || key === "uri" || key === "address" || key === "endpoint")
    ) {
      remotes.set("origin", value);
      continue;
    }

    const namedRemote = /^remotes?\.["']?([^"'\]]+)["']?$/i.exec(currentSection);
    if (
      namedRemote &&
      (key === "url" || key === "uri" || key === "address" || key === "endpoint")
    ) {
      remotes.set(namedRemote[1]!, value);
      continue;
    }

    if (currentSection === "" && (key === "remote_url" || key === "remote" || key === "url")) {
      if (value.includes("://") || value.includes("@")) {
        remotes.set("origin", value);
      }
    }
  }

  return Array.from(remotes.entries()).map(([name, url]) => ({ name, url }));
}
