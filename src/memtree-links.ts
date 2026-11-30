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

export interface StoredMemtreeLink {
  url: string;
  index: string;
  sourceTokens?: number;
  compressed: boolean;
  updatedAt: string;
}

export const MEMTREE_LINKS_MAX_SESSIONS = 200;

export class MemtreeLinkStore {
  private entries: Record<string, unknown>;

  constructor(
    readonly filePath: string,
    private readonly maxSessions = MEMTREE_LINKS_MAX_SESSIONS
  ) {
    this.entries = this.readAll();
  }

  /** Pick up pages another process wrote before an in-app resume. */
  reload(): void {
    this.entries = this.readAll();
  }

  get(sessionId: string): StoredMemtreeLink | undefined {
    const entry = this.entries[sessionId];
    return isStoredLink(entry) ? entry : undefined;
  }

  /** Whether any session other than `sessionId` has a stored page. */
  hasOtherSession(sessionId: string | undefined): boolean {
    return Object.entries(this.entries).some(([id, v]) => id !== sessionId && isStoredLink(v));
  }

  put(sessionId: string, link: Omit<StoredMemtreeLink, "updatedAt">): void {
    const cached = this.get(sessionId);
    if (cached && cached.url === link.url && cached.sourceTokens === link.sourceTokens &&
        cached.index === link.index && cached.compressed === link.compressed) return;
    try {
      const all = this.readAll();
      all[sessionId] = { ...link, updatedAt: new Date().toISOString() };
      const kept = Object.entries(all)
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
