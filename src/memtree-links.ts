/**
 * The newest MemTree page per Claude Code session, kept on disk so a resumed
 * session (`claude --resume`, `/resume`) can show its link before the first
 * new turn. A fresh ccc process starts with no in-memory state, and the page
 * URL comes only from compress responses, so without this a resumed session
 * shows no link until its next compressed turn.
 *
 * Small JSON file, read and rewritten whole; bounded to the most recent
 * sessions. Every failure is swallowed: the link is a convenience and must
 * never break a request or a hook.
 */
import fs from "node:fs";
import path from "node:path";
import { getConfigDir } from "./config.js";

export interface StoredMemtreeLink {
  url: string;
  index: string;
  sourceTokens?: number;
  fingerprint?: string;
  compressed: boolean;
  updatedAt: string;
}

export const MEMTREE_LINKS_MAX_SESSIONS = 200;

export class MemtreeLinkStore {
  private entries: Record<string, unknown>;

  constructor(
    readonly filePath = path.join(getConfigDir(), "memtree-links.json"),
    private readonly maxSessions = MEMTREE_LINKS_MAX_SESSIONS
  ) {
    this.entries = this.readAll();
  }

  /** Pick up pages another process wrote before an in-app resume. */
  reload(): void {
    this.entries = this.readAll();
  }

  get(sessionId: string, fingerprint?: string): StoredMemtreeLink | undefined {
    const entry = this.entries[sessionId];
    if (!isStoredLink(entry)) return undefined;
    return fingerprint && entry.fingerprint === fingerprint
      ? entry : { ...entry, sourceTokens: undefined };
  }

  /** Whether any session other than `sessionId` has a stored page. */
  hasOtherSession(sessionId: string | undefined): boolean {
    return Object.entries(this.entries).some(([id, v]) => id !== sessionId && isStoredLink(v));
  }

  remove(sessionId: string): void {
    this.reload();
    if (!Object.hasOwn(this.entries, sessionId)) return;
    delete this.entries[sessionId];
    this.save();
  }

  clearCount(sessionId: string, fingerprint?: string): void {
    this.reload();
    const current = this.get(sessionId, fingerprint);
    if (current?.sourceTokens === undefined) return;
    this.entries[sessionId] = { ...current, sourceTokens: undefined };
    this.save();
  }

  put(sessionId: string, link: Omit<StoredMemtreeLink, "updatedAt" | "fingerprint">, fingerprint?: string): void {
    this.reload();
    const cached = this.entries[sessionId];
    const sourceTokens = fingerprint ? link.sourceTokens : undefined;
    if (isStoredLink(cached) && cached.fingerprint === fingerprint &&
        cached.url === link.url && cached.sourceTokens === sourceTokens &&
        cached.index === link.index && cached.compressed === link.compressed) return;
    this.entries[sessionId] = { ...link, fingerprint, sourceTokens, updatedAt: new Date().toISOString() };
    this.save();
  }

  private save(): void {
    try {
      const kept = Object.entries(this.entries)
        .filter(([, v]) => isStoredLink(v))
        .sort(([, a], [, b]) => (b as StoredMemtreeLink).updatedAt.localeCompare((a as StoredMemtreeLink).updatedAt))
        .slice(0, this.maxSessions);
      const entries = Object.fromEntries(kept);
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      // Write-then-rename so a concurrent reader never sees a torn file.
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      this.entries = entries;
    } catch {
      // A lost link is a missed convenience, never an error.
    }
  }

  private readAll(): Record<string, unknown> {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
}

function isStoredLink(value: unknown): value is StoredMemtreeLink {
  const v = value as StoredMemtreeLink;
  return (
    !!v &&
    typeof v === "object" &&
    typeof v.url === "string" &&
    /^https?:\/\//.test(v.url) &&
    typeof v.index === "string" &&
    v.index.length > 0 &&
    typeof v.compressed === "boolean" &&
    typeof v.updatedAt === "string"
  );
}
