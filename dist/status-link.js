/**
 * The session's newest MemTree link, cached on disk for Claude Code's status line.
 *
 * The proxy publishes a small JSON record when it learns a page or its size. The renderer
 * reads that record once. The adjacent .url remains a bare URL for custom status lines
 * and older clients. Both files use write-then-rename and are pruned together.
 */
import fs from "node:fs";
import path from "node:path";
import { sourceTokens } from "./tree-tokens.js";
import { getConfigDir } from "./config.js";
export const STATUS_LINK_DIR = "statusline";
export const STATUS_LINK_SUFFIX = ".url";
/** Session ids Claude Code uses (UUIDs); anything else never names a file. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_FILES = 200;
/** Prune at most this often (a directory listing per write would be wasteful). */
const PRUNE_EVERY_WRITES = 20;
export function statusLinkDir() {
    return path.join(getConfigDir(), STATUS_LINK_DIR);
}
/** The atomic display record. Older proxies wrote only the public .url file. */
export function readStatusPage(sessionId, dir = statusLinkDir()) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
        return undefined;
    try {
        const page = JSON.parse(fs.readFileSync(path.join(dir, `${sessionId}.json`), "utf8"));
        if (typeof page?.url === "string" && /^https?:\/\/\S+$/.test(page.url)) {
            return { url: page.url, sourceTokens: sourceTokens(page.sourceTokens) };
        }
    }
    catch {
        // Fall back to the URL-only file, including when upgrading an existing session.
    }
    const url = readStatusLink(sessionId, dir);
    return url === undefined ? undefined : { url };
}
/** The cached link for `sessionId`, or undefined. Never throws. */
export function readStatusLink(sessionId, dir = statusLinkDir()) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
        return undefined;
    try {
        const url = fs.readFileSync(path.join(dir, `${sessionId}${STATUS_LINK_SUFFIX}`), "utf-8")
            .trim();
        return /^https?:\/\/\S+$/.test(url) ? url : undefined;
    }
    catch {
        return undefined;
    }
}
/** A render counts for one minute, and only in the interactive run that observed it. */
const HEARTBEAT_TTL_MS = 60_000;
export function recordStatuslineRender(sessionId, url, dir = statusLinkDir()) {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
        return;
    const file = path.join(dir, `${sessionId}.heartbeat`);
    try {
        if (url === undefined) {
            fs.unlinkSync(file);
            return;
        }
        // The adjacent .url file already exists if we just printed its link.
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ sessionId, url, at: Date.now() }), { mode: 0o600 });
        fs.renameSync(tmp, file);
    }
    catch {
        // Stop falls back to printing when the renderer cannot record a heartbeat.
    }
}
export function recentlyRenderedLink(sessionId, since, dir) {
    if (!SESSION_ID.test(sessionId))
        return undefined;
    try {
        const { sessionId: id, url, at } = JSON.parse(fs.readFileSync(path.join(dir, `${sessionId}.heartbeat`), "utf8"));
        const now = Date.now();
        if (id === sessionId && typeof url === "string" && typeof at === "number" &&
            at >= since && at <= now && now - at < HEARTBEAT_TTL_MS)
            return url;
    }
    catch {
        // Missing or unreadable evidence keeps the Stop link.
    }
    return undefined;
}
export class StatusLinkFiles {
    dir;
    maxFiles;
    written = new Map();
    writes = 0;
    constructor(dir = statusLinkDir(), maxFiles = MAX_FILES) {
        this.dir = dir;
        this.maxFiles = maxFiles;
    }
    /** Record `url` as the session's link; writes only when it changed. Never throws. */
    write(sessionId, url, tokens) {
        if (!sessionId || !SESSION_ID.test(sessionId) || !url || !/^https?:\/\/\S+$/.test(url))
            return;
        // Unchanged and still on disk as written (another ccc process may have pruned it, or
        // written an older link for the same resumed session).
        const record = JSON.stringify({ url, sourceTokens: sourceTokens(tokens) });
        const display = path.join(this.dir, `${sessionId}.json`);
        const file = path.join(this.dir, `${sessionId}${STATUS_LINK_SUFFIX}`);
        try {
            if (this.written.get(sessionId) === record && readStatusLink(sessionId, this.dir) === url &&
                fs.existsSync(display) && fs.readFileSync(display, "utf8") === record)
                return;
            fs.mkdirSync(this.dir, { recursive: true });
            writeAtomic(file, `${url}\n`);
            writeAtomic(display, record);
            this.remember(sessionId, record);
            if (++this.writes % PRUNE_EVERY_WRITES === 1)
                this.prune();
        }
        catch {
            // A missed status-line link is never an error.
        }
    }
    /** Remove the session's link (a stale one with nothing to replace it). Never throws. */
    remove(sessionId) {
        if (!SESSION_ID.test(sessionId))
            return;
        this.written.delete(sessionId);
        recordStatuslineRender(sessionId, undefined, this.dir);
        for (const suffix of [".json", STATUS_LINK_SUFFIX]) {
            try {
                fs.unlinkSync(path.join(this.dir, `${sessionId}${suffix}`));
            }
            catch {
                // Already gone.
            }
        }
    }
    remember(sessionId, record) {
        this.written.delete(sessionId);
        this.written.set(sessionId, record);
        while (this.written.size > this.maxFiles)
            this.written.delete(this.written.keys().next().value);
    }
    /** Keep the newest maxFiles links (by modification time). */
    prune() {
        const files = fs.readdirSync(this.dir)
            .filter((name) => name.endsWith(STATUS_LINK_SUFFIX))
            .map((name) => ({ name, at: mtime(path.join(this.dir, name)) }))
            .sort((a, b) => b.at - a.at);
        for (const { name } of files.slice(this.maxFiles)) {
            this.remove(name.slice(0, -STATUS_LINK_SUFFIX.length));
        }
    }
}
function writeAtomic(file, text) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
}
function mtime(file) {
    try {
        return fs.statSync(file).mtimeMs;
    }
    catch {
        return 0;
    }
}
//# sourceMappingURL=status-link.js.map