/**
 * The newest completed MemTree for a Claude Code session, asked of the server.
 *
 * The proxy learns a page only from compress responses: the tree the session's
 * memory was built from. Once a session has compressed it can reuse that
 * byte-stable prefix for days while index-only calls keep building newer
 * trees, so the compress page goes stale as a link to show the user. The
 * server knows the newest one: `GET /v1/memtree/sessions` reports each
 * session's `latest_tree` (newest main-lane row whose tree completed), and
 * `q` matches session ids (polychat 0202eaa). Follow cursors because other
 * sessions can quote that id. The older exact-session pages endpoint excludes
 * index-only calls and does not identify completed trees, so cannot answer this.
 *
 * The user-facing link uses this. `/memtree/current` (the MCP tools' `tree:
 * "current"`) keeps answering the memory's source page, since the node ids in
 * the memory message belong to that tree, and falls back to this (`current`)
 * only when this process has no page for the session: after a restart, a
 * session whose history goes as index-only calls has a tree on the server but
 * no served index here.
 *
 * Never blocks a request: `peek` answers from the cache and refreshes in the
 * background; `settle` waits a bounded time, for hooks that can afford it.
 * Transient failures can fall back to the source page. Access denials clear it.
 */

import { sourceTokens } from "./tree-tokens.js";

/** Seconds-scale freshness: trees complete every few turns, a link may lag one. */
export const NEWEST_TREE_TTL_MS = 60_000;
/** A server without the endpoint (404/405) is not asked again for this long. */
export const NEWEST_TREE_UNSUPPORTED_MS = 30 * 60_000;
/** Most a hook waits for an answer (Claude Code's hook relay gives up at 4 s). */
export const NEWEST_TREE_WAIT_MS = 2_500;
/**
 * A lookup that has not answered by then is dropped; the next peek retries. Lookups run
 * in the background (callers wait at most their own bound), and the server's sessions
 * query took 7-22 s on staging (2026-11-12), so at 10 s most of them were dropped and
 * the link went stale.
 */
export const NEWEST_TREE_FETCH_TIMEOUT_MS = 30_000;
/** Most `/memtree/current` waits: an MCP tool call can afford a typical lookup. */
export const NEWEST_TREE_CURRENT_WAIT_MS = 10_000;
/** `q` also matches titles/snippets that quote the id; follow bounded pages. */
const SESSIONS_LIMIT = 10;
const MAX_SESSIONS = 200;
const MAX_PENDING = 8;
const MAX_PAGES = 32;
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Explicit access refusals invalidate displayed links, even with a previously valid key. */
export function linkAccessDenied(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 451;
}

export interface NewestTree {
  /** The server-selected page, including its pinned namespace and source. */
  url: string;
  sourceTokens?: number;
  /** What makes the link news: the pinned tree ref. */
  key: string;
  /**
   * The session's stable link (`/m/sessions/<id>`), when the server names one: it sends
   * the owner to the session's newest page, so a link shown for long (the status line)
   * never goes stale. Older servers name none.
   */
  sessionUrl?: string;
}

/** GET a polychat path with the user's key (MemtreeClient.fetchMemTree). */
export type NewestTreeFetch = (
  pathAndQuery: string,
  signal: AbortSignal
) => Promise<{ status: number; body: Buffer }>;

/** `answered`: the server listed this session's tree or its absence (not a failure). */
export interface NewestTreeAnswer {
  tree?: NewestTree;
  answered: boolean;
}

interface Entry {
  denied?: boolean;
  sessionUrl?: string;
  tree?: NewestTree;
  fetchedAt: number;
  /**
   * The server said what this session's tree is, or that it has none. A failed
   * refresh keeps a known tree but not a known absence: the tree may exist now.
   */
  answered: boolean;
}

export class NewestTreeLookup {
  private readonly entries = new Map<string, Entry>();
  private readonly inFlight = new Map<string, {
    promise: Promise<NewestTree | undefined>; dirty: boolean;
  }>();
  // Count the actual transports too: a fetch adapter ignoring abort must not
  // allow timed-out requests to accumulate behind new lookups.
  private activeFetches = 0;
  private unsupportedUntil = 0;
  private readonly listeners: ((sessionId: string, tree: NewestTree) => void)[] = [];
  /** Session → its stable link (`links.url`), tree or not; it never changes. Bounded. */
  private readonly sessionUrls = new Map<string, string>();
  private readonly sessionLinkListeners: ((sessionId: string, url: string) => void)[] = [];
  private readonly noTreeListeners: ((sessionId: string, denied: boolean) => void)[] = [];

  constructor(
    private readonly fetchPath: NewestTreeFetch,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = NEWEST_TREE_TTL_MS,
    private readonly fetchTimeoutMs = NEWEST_TREE_FETCH_TIMEOUT_MS
  ) {}

  /** Call `listener` whenever a lookup answers with a session's tree (the status line). */
  onTree(listener: (sessionId: string, tree: NewestTree) => void): void {
    this.listeners.push(listener);
  }

  /** Call `listener` when a lookup first names a session's stable link (the status line). */
  onSessionLink(listener: (sessionId: string, url: string) => void): void {
    this.sessionLinkListeners.push(listener);
  }

  /** The session's stable link, once any lookup named it (even before its first tree). */
  sessionUrl(sessionId: string | undefined): string | undefined {
    return sessionId === undefined ? undefined : this.sessionUrls.get(sessionId);
  }

  /** Call `listener` when the server reports no tree or refuses access to this session. */
  onNoTree(listener: (sessionId: string, denied: boolean) => void): void {
    this.noTreeListeners.push(listener);
  }

  private notifyAnswered(sessionId: string, denied: boolean): void {
    for (const listener of this.noTreeListeners) {
      try {
        listener(sessionId, denied);
      } catch {
        // A listener's failure never fails the lookup.
      }
    }
  }

  /** A refused session cannot fall back to a previously published link. */
  denied(sessionId: string): boolean {
    return this.entries.get(sessionId)?.denied === true;
  }

  deny(sessionId: string): void {
    const running = this.inFlight.get(sessionId);
    if (running) running.dirty = true;
    this.remember(sessionId, { denied: true, fetchedAt: this.now(), answered: true });
  }

  /** Whether the server has answered for this session (a tree or its absence). */
  answered(sessionId: string): boolean {
    return this.entries.get(sessionId)?.answered === true;
  }

  /** Read the last answer without starting a refresh (stable status-line links). */
  cached(sessionId: string): NewestTree | undefined {
    return this.entries.get(sessionId)?.tree;
  }

  /** The cached answer, refreshing in the background when stale. Never waits. */
  peek(sessionId: string | undefined): NewestTree | undefined {
    if (!sessionId || !SESSION_ID.test(sessionId)) return undefined;
    const entry = this.entries.get(sessionId);
    if (!entry || this.now() - entry.fetchedAt >= this.ttlMs) void this.refresh(sessionId);
    return entry?.tree;
  }

  /** A fresh answer if one arrives within `waitMs`, else the cached one. */
  async settle(sessionId: string | undefined, waitMs = NEWEST_TREE_WAIT_MS): Promise<NewestTree | undefined> {
    const cached = this.peek(sessionId);
    const pending = sessionId ? this.inFlight.get(sessionId) : undefined;
    if (!pending) return cached;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      pending.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    // A denial or invalidation during the wait also supersedes the original cached tree.
    return this.entries.get(sessionId!)?.tree;
  }

  /**
   * `settle`, saying whether the server answered for this session, so "no
   * tree" is told apart from "could not ask" (`/memtree/current`). Only a
   * fresh answer says "none": an expired one that could not be refreshed
   * (capacity, a server without the endpoint) is unknown, while a known tree
   * is kept. Waits at most twice `waitMs` (once more after an invalidation).
   */
  async current(sessionId: string, waitMs = NEWEST_TREE_CURRENT_WAIT_MS): Promise<NewestTreeAnswer> {
    await this.settle(sessionId, waitMs);
    // A newer page invalidated the lookup it waited on: wait for its replacement.
    if (!this.entries.has(sessionId) && this.inFlight.has(sessionId)) {
      await this.settle(sessionId, waitMs);
    }
    const entry = this.entries.get(sessionId);
    if (!entry) return { answered: false };
    if (entry.tree) return { tree: entry.tree, answered: entry.answered };
    return { answered: entry.answered && this.now() - entry.fetchedAt < this.ttlMs };
  }

  /**
   * Forget a session's answer and ask again: a newer compress page just
   * arrived, so a cached or in-flight answer may predate it.
   */
  invalidate(sessionId: string): void {
    this.entries.delete(sessionId);
    const running = this.inFlight.get(sessionId);
    if (running) running.dirty = true;
    else this.peek(sessionId);
  }

  private refresh(sessionId: string): Promise<NewestTree | undefined> {
    const running = this.inFlight.get(sessionId);
    if (running) return running.promise;
    if (this.now() < this.unsupportedUntil || this.inFlight.size >= MAX_PENDING ||
        this.activeFetches >= MAX_PENDING) return Promise.resolve(undefined);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    timer.unref();
    const flight = { promise: Promise.resolve<NewestTree | undefined>(undefined), dirty: false };
    flight.promise = this.ask(sessionId, controller.signal).then((entry) => {
      clearTimeout(timer);
      this.inFlight.delete(sessionId);
      // Coalesce all invalidations during this lookup into one replacement.
      if (flight.dirty && !entry?.denied) {
        this.peek(sessionId);
        return undefined;
      }
      if (entry) this.remember(sessionId, entry);
      return entry?.tree;
    });
    this.inFlight.set(sessionId, flight);
    return flight.promise;
  }

  private async fetch(path: string, signal: AbortSignal): Promise<{ status: number; body: Buffer }> {
    signal.throwIfAborted();
    if (this.activeFetches >= MAX_PENDING) throw new Error("Lookup capacity reached");
    this.activeFetches++;
    let onAbort: () => void = () => {};
    try {
      // Promise.resolve also turns synchronous adapter throws into rejections.
      const transport = Promise.resolve().then(() => {
        signal.throwIfAborted();
        return this.fetchPath(path, signal);
      }).finally(() => { this.activeFetches--; });
      return await Promise.race([
        transport,
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** All pages share one deadline. Transient failures retain the last known answer. */
  private async ask(sessionId: string, signal: AbortSignal): Promise<Entry | undefined> {
    const known = this.entries.get(sessionId);
    const entry = (): Entry => ({
      tree: known?.tree, denied: known?.denied, fetchedAt: this.now(),
      answered: known?.tree !== undefined || known?.denied === true,
    });
    const answer = (tree?: NewestTree, sessionUrl?: string): Entry => ({
      tree, sessionUrl, fetchedAt: this.now(), answered: true,
    });
    const query = new URLSearchParams({ q: sessionId, limit: String(SESSIONS_LIMIT) });
    const cursors = new Set<string>();
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await this.fetch(`/v1/memtree/sessions?${query}`, signal);
        if (linkAccessDenied(res.status)) return { denied: true, fetchedAt: this.now(), answered: true };
        if (res.status === 404 || res.status === 405) {
          this.unsupportedUntil = this.now() + NEWEST_TREE_UNSUPPORTED_MS;
          return undefined;
        }
        if (res.status !== 200) return entry();
        const body = JSON.parse(res.body.toString("utf-8"));
        if (!Array.isArray(body?.sessions)) return entry();
        const exact = body.sessions.find(
          (s: { session_id?: unknown } | null) => s?.session_id === sessionId
        ) as { latest_tree?: unknown } | undefined;
        if (exact) {
          const sessionUrl = sessionUrlFrom(exact);
          if (exact.latest_tree === null || exact.latest_tree === undefined) return answer(undefined, sessionUrl);
          const tree = newestTreeFrom(body, sessionId);
          // An unusable tree is not "none": keep what was known, like a failure.
          return tree ? answer(tree, sessionUrl) : { ...entry(), sessionUrl };
        }
        const cursor = body.next_cursor;
        if (cursor === null || cursor === undefined || cursor === "") return answer();
        if (typeof cursor !== "string" || cursors.has(cursor)) return entry();
        cursors.add(cursor);
        query.set("cursor", cursor);
      }
    } catch {
      // Offline, aborted, malformed JSON: notices still use the source page.
    }
    return entry();
  }

  private rememberSessionUrl(sessionId: string, url: string | undefined): void {
    if (url === undefined || this.sessionUrls.get(sessionId) === url) return;
    this.sessionUrls.delete(sessionId);
    this.sessionUrls.set(sessionId, url);
    while (this.sessionUrls.size > MAX_SESSIONS) {
      this.sessionUrls.delete(this.sessionUrls.keys().next().value!);
    }
    for (const listener of this.sessionLinkListeners) {
      try {
        listener(sessionId, url);
      } catch {
        // A listener's failure never fails the lookup.
      }
    }
  }

  private remember(sessionId: string, entry: Entry): void {
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    while (this.entries.size > MAX_SESSIONS) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    if (entry.denied) this.sessionUrls.delete(sessionId);
    else this.rememberSessionUrl(sessionId, entry.sessionUrl);
    if (!entry.tree) {
      if (entry.answered) this.notifyAnswered(sessionId, !!entry.denied);
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(sessionId, entry.tree);
      } catch {
        // A listener's failure never fails the lookup.
      }
    }
  }
}

/**
 * The newest tree of exactly `sessionId` in a `/v1/memtree/sessions` body, or
 * undefined. `q` is a substring match over titles and snippets too, so only an
 * item whose `session_id` is this session counts: never another session's tree.
 */
export function newestTreeFrom(body: unknown, sessionId: string): NewestTree | undefined {
  const sessions = (body as { sessions?: unknown })?.sessions;
  if (!Array.isArray(sessions)) return undefined;
  const item = sessions.find(
    (s) => s && typeof s === "object" && (s as { session_id?: unknown }).session_id === sessionId
  ) as { latest_tree?: unknown } | undefined;
  const tree = item?.latest_tree as
    | { request_id?: unknown; ref?: unknown; source_tokens?: unknown; links?: { url?: unknown } }
    | null
    | undefined;
  if (!tree || typeof tree.request_id !== "string" || typeof tree.links?.url !== "string") {
    return undefined;
  }
  const url = validatedTreeUrl(tree.links.url);
  if (!url) return undefined;
  const key = typeof tree.ref === "string" && tree.ref ? tree.ref : tree.request_id;
  const sessionUrl = sessionUrlFrom(item);
  const tokens = sourceTokens(tree.source_tokens);
  return { url, key, ...(sessionUrl && { sessionUrl }),
    ...(tokens !== undefined && { sourceTokens: tokens }) };
}

/** A sessions item's stable link (`links.url`, polychat's /m/sessions/<id>), validated. */
export function sessionUrlFrom(item: unknown): string | undefined {
  const { links, session_id: sessionId } =
    (item ?? {}) as { links?: { url?: unknown }; session_id?: unknown };
  const url = typeof links?.url === "string" ? validatedTreeUrl(links.url) : undefined;
  // Only this session's own stable link (review r9): never another page.
  const own = typeof sessionId === "string" &&
    url?.split(/[?#]/)[0].endsWith(`/m/sessions/${encodeURIComponent(sessionId)}`);
  return own ? url : undefined;
}

/** Preserve the server-selected reference; shortening it can select another tree. */
export function validatedTreeUrl(serverUrl: string): string | undefined {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}
