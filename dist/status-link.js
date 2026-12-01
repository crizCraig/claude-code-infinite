/**
 * The session's newest MemTree link, cached on disk for Claude Code's status line.
 *
 * The proxy publishes the URL in `<session id>.url` and a display record in
 * `<session id>.json`. The renderer checks the record against the published URL before
 * displaying the optional count. Both files are written by rename.
 */
import fs from "node:fs";
import { treeLink } from "./tree-tokens.js";
import path from "node:path";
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
/** A legacy .url or a mismatched record still renders the published URL. */
export function readStatusPage(sessionId, dir = statusLinkDir()) {
    const url = readStatusLink(sessionId, dir);
    return url ? readRecord(sessionId, dir, url) ?? { url } : undefined;
}
function readRecord(sessionId, dir, url) {
    try {
        const record = JSON.parse(fs.readFileSync(path.join(dir, `${sessionId}.json`), "utf8"));
        if (record?.url === url)
            return treeLink(record);
    }
    catch {
        // Older versions publish only the URL.
    }
    return undefined;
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
    /** Keep the legacy URL's write and prune schedule, and publish its whole display record. */
    write(sessionId, page) {
        if (!sessionId || !SESSION_ID.test(sessionId) || !/^https?:\/\/\S+$/.test(page.url))
            return;
        const { url } = page;
        const sameUrl = this.written.get(sessionId) === url && readStatusLink(sessionId, this.dir) === url;
        try {
            const record = sameUrl && readRecord(sessionId, this.dir, url);
            if (record && record.size === page.size)
                return;
            if (!sameUrl)
                fs.mkdirSync(this.dir, { recursive: true });
            try {
                writeAtomic(path.join(this.dir, `${sessionId}.json`), JSON.stringify(treeLink(page)));
            }
            catch {
                // Still publish the legacy URL when the display record is unwritable.
            }
            if (sameUrl)
                return;
            writeAtomic(path.join(this.dir, `${sessionId}${STATUS_LINK_SUFFIX}`), `${url}\n`);
            this.remember(sessionId, url);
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
        for (const suffix of [STATUS_LINK_SUFFIX, ".json"]) {
            try {
                fs.unlinkSync(path.join(this.dir, `${sessionId}${suffix}`));
            }
            catch {
                // Already gone.
            }
        }
    }
    remember(sessionId, url) {
        this.written.delete(sessionId);
        this.written.set(sessionId, url);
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
function writeAtomic(file, data) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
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