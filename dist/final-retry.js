/** Local final-index receipts. No transcript paths, credentials or message bytes on disk. */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn, setTimeout as wait } from "node:timers/promises";
import { appendReplyText, defaultProjectsDir, findTranscript, transcriptReply } from "./transcript-usage.js";
import { acquireUpdateLock, releaseUpdateLock } from "./update-lock.js";
import { ImageRefs } from "./image-refs.js";
import { dropOldestImages } from "./memtree-body.js";
import { stripCcSystemReminders } from "./turns.js";
const MINUTE = 60_000;
const MAX_AGE = 24 * 60 * MINUTE;
const MAX_RETRIES = 8;
const safeId = /^[a-zA-Z0-9-]{1,128}$/;
const hash = (value) => createHash("sha256").update(value).digest("hex");
export function accepted(answer) {
    return answer !== null && (answer.index_accepted === true || answer.index_accepted === undefined);
}
/** The server pops the system prompt before hashing. Require every other message
 * to match, including tool output, before uploading anything from a transcript. */
function digest(messages) {
    const h = createHash("sha256");
    for (const { role, content } of withoutSystem(messages)) {
        // Mirror messages_for_hashing: cache breakpoints move every turn, and CC
        // alternates between string user text and a single text block.
        const value = role === "user" && typeof content === "string"
            ? [{ type: "text", text: content }] : content;
        h.update(JSON.stringify([role, value], (key, part) => {
            if (key === "cache_control")
                return undefined;
            if (!part || typeof part !== "object" || Array.isArray(part))
                return part;
            return Object.fromEntries(Object.keys(part).sort().map(k => [k, part[k]]));
        }));
    }
    return h.digest("hex");
}
function withoutSystem(messages) {
    return messages[0]?.role === "system" ? messages.slice(1) : messages;
}
function snapshot(file) {
    const stat = fs.statSync(file, { bigint: true });
    return hash([file, stat.ino, stat.size, stat.mtimeNs].join("/"));
}
function remove(file) {
    try {
        fs.unlinkSync(file);
    }
    catch { /* best effort */ }
}
export class FinalRetries {
    account;
    projects;
    backend;
    queue;
    root;
    delivered = new Map();
    constructor(options, url, account) {
        this.account = account;
        this.projects = options.projects ?? defaultProjectsDir();
        this.root = hash(path.resolve(this.projects));
        this.queue = options.queue;
        this.backend = hash(url);
    }
    // The request may precede Claude's transcript append. Invalidate even a
    // constructor retry which is currently reading the old file.
    supersede(session, messages) {
        const key = this.key(session);
        if (!fs.existsSync(key))
            return;
        const prior = this.read(key);
        if (!prior || prior.stopped || prior.source === digest(stripCcSystemReminders(messages)))
            return;
        void this.locked(key, current => {
            if (current?.source === prior.source && !current.stopped)
                remove(key);
        });
    }
    async submit(session, agent, messages, limit, send) {
        if (!safeId.test(session) || (agent !== undefined && !safeId.test(agent)))
            return accepted(await send());
        const file = this.transcript(session, agent);
        const key = this.key(session, agent);
        const source = digest(messages);
        if (this.delivered.get(key) === source)
            return true;
        let stamp;
        try {
            // An unavailable transcript can still have a terminal disposition,
            // but an empty snapshot can never authorize a replay.
            stamp = file ? snapshot(file) : "";
            fs.mkdirSync(this.queue, { recursive: true, mode: 0o700 });
        }
        catch {
            return accepted(await send());
        }
        const row = { session, agent, limit, account: this.account, backend: this.backend,
            root: this.root, snapshot: stamp, source, count: withoutSystem(messages).length,
            id: randomUUID(), digest: "", refMask: "", dropped: 0, attempts: 0,
            created: Date.now(), due: 0 };
        return this.attempt(key, file, row, messages, send);
    }
    /** One due upload per activity. Reads here are hints only. Recheck under
     * the file lock after async reconstruction, immediately before fetch. */
    async retry(signal, normalize, send) {
        let names;
        try {
            names = fs.readdirSync(this.queue);
        }
        catch {
            return;
        }
        for (const name of names) {
            if (!/^[a-f0-9]{64}\.json$/.test(name))
                continue;
            const key = path.join(this.queue, name);
            const row = this.read(key);
            if (!row || row.account !== this.account || row.backend !== this.backend || row.root !== this.root)
                continue;
            const discard = () => this.locked(key, current => {
                if (current?.id === row.id)
                    remove(key);
            });
            if (this.expired(row)) {
                await discard();
                continue;
            }
            if (row.stopped || row.attempts >= MAX_RETRIES || row.due > Date.now())
                continue;
            const file = this.transcript(row.session, row.agent);
            if (!file) {
                await discard();
                continue;
            }
            try {
                if (snapshot(file) !== row.snapshot) {
                    await discard();
                    continue;
                }
                const messages = await rebuild(file, row, signal, normalize);
                signal.throwIfAborted();
                if (!messages || snapshot(file) !== row.snapshot) {
                    await discard();
                    continue;
                }
                const replay = replayImages(messages, row);
                if (digest(replay.value) !== row.digest) {
                    await discard();
                    continue;
                }
                const next = { ...row, id: randomUUID(), attempts: row.attempts + 1 };
                await this.attempt(key, file, next, messages, check => send(messages, next, check, replay), row.id);
                return;
            }
            catch {
                if (signal.aborted)
                    return;
                await discard();
            }
        }
    }
    async attempt(key, file, row, messages, send, previousId) {
        let claimed = false;
        // A 409 can trigger a second plan. Only a definitively refused initial
        // upload may change its fingerprint. Replays must match on every POST.
        const check = async (payload, refs, dropped) => {
            const fingerprint = digest(JSON.parse(payload).messages);
            if (previousId && fingerprint !== row.digest)
                return false;
            const mask = previousId ? row.refMask : referenceMask(messages, refs);
            const saved = await this.locked(key, current => {
                if (claimed || previousId) {
                    if (!current || current.id !== (claimed ? row.id : previousId) ||
                        current.stopped || this.expired(current) || (file && snapshot(file) !== row.snapshot))
                        return false;
                    if (!claimed && current.due > Date.now())
                        return false;
                }
                else if (current && !this.expired(current) && current.source === row.source) {
                    // Only retry() can verify an existing receipt's exact transcript tail.
                    return false;
                }
                if (!previousId) {
                    row.digest = fingerprint;
                    row.dropped = dropped;
                    row.refMask = mask;
                }
                // Longer than the entire 120s HTTP budget. A crashed owner loses
                // the claim after this lease, with the attempt already counted.
                row.due = Date.now() + 3 * MINUTE;
                this.write(key, row);
                return true;
            });
            if (saved)
                claimed = true;
            return !!saved;
        };
        let ok = false;
        let retry = true;
        let minimum = 0;
        try {
            const answer = await send(check);
            ok = accepted(answer);
            retry = !["blocked", "below_threshold"].includes(answer?.index_reason ?? "");
            minimum = (answer?.index_retry_after_seconds ?? 0) * 1000;
            return ok;
        }
        catch (err) {
            const status = err?.status;
            retry = status === undefined || status === 408 || status === 429 || status >= 500;
            return false;
        }
        finally {
            if (claimed) {
                await this.locked(key, current => {
                    if (current?.id !== row.id)
                        return;
                    if (ok) {
                        this.delivered.set(key, row.source);
                        if (this.delivered.size > 64)
                            this.delivered.delete(this.delivered.keys().next().value);
                        remove(key);
                        return;
                    }
                    if (!retry || row.attempts >= MAX_RETRIES) {
                        row.stopped = retry ? "exhausted" : "terminal";
                        row.refMask = "";
                    }
                    const delay = MINUTE * Math.min(120, 2 ** row.attempts);
                    row.due = Date.now() + Math.max(delay, Number.isFinite(minimum) ? minimum : 0);
                    this.write(key, row);
                });
            }
        }
    }
    // The updater's PID/token file protocol also works on Windows. Keep the
    // critical section synchronous and never hold the store lock over HTTP.
    async locked(key, update) {
        const dir = key + ".lock";
        // Two simultaneous lock entrants may both back off. Retry with jitter,
        // particularly when recording a definitive answer after the upload.
        for (let i = 0; i < 8; i++) {
            if (i)
                await wait(3 + Math.random() * 8);
            try {
                const token = acquireUpdateLock(dir, Date.now());
                if (!token)
                    continue;
                try {
                    return update(this.read(key));
                }
                finally {
                    releaseUpdateLock(dir, token);
                    try {
                        fs.rmdirSync(dir);
                    }
                    catch { /* another owner */ }
                }
            }
            catch {
                return;
            }
        }
    }
    expired(row) { return Date.now() - row.created >= MAX_AGE; }
    transcript(session, agent) {
        if (!safeId.test(session) || (agent !== undefined && !safeId.test(agent)))
            return;
        return findTranscript(this.projects, session, agent);
    }
    key(session, agent) {
        const key = hash(JSON.stringify([this.backend, this.account, this.root, session, agent]));
        return path.join(this.queue, key + ".json");
    }
    read(file) {
        try {
            if (fs.statSync(file).size > 2048)
                return;
            const r = JSON.parse(fs.readFileSync(file, "utf8"));
            if (typeof r.session !== "string" || !safeId.test(r.session) ||
                (r.agent !== undefined && (typeof r.agent !== "string" || !safeId.test(r.agent))) ||
                ![r.created, r.attempts, r.due, r.limit, r.count].every(n => Number.isSafeInteger(n) && n >= 0) ||
                typeof r.refMask !== "string" || !Number.isSafeInteger(r.dropped) || r.dropped < 0 ||
                typeof r.id !== "string" || this.key(r.session, r.agent) !== file)
                return;
            return r;
        }
        catch {
            return;
        }
    }
    write(file, row) {
        fs.mkdirSync(this.queue, { recursive: true, mode: 0o700 });
        const temp = file + "." + randomUUID();
        try {
            fs.writeFileSync(temp, JSON.stringify(row), { mode: 0o600, flag: "wx" });
            fs.renameSync(temp, file);
        }
        finally {
            remove(temp);
        }
    }
}
/** Walk the active parent chain, ignoring transcript-only metadata. Claude Code
 * records separate assistant blocks and often wraps user text on the wire. */
async function rebuild(file, row, signal, normalize) {
    if (fs.statSync(file).size > 256 * 1024 * 1024)
        return;
    const lines = (await fs.promises.readFile(file, { encoding: "utf8", signal })).split("\n");
    const reverse = [];
    let parent;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (i % 100 === 0)
            await yieldTurn(undefined, { signal });
        if (!lines[i].trim())
            continue;
        const entry = JSON.parse(lines[i]);
        if (parent === null)
            break;
        if (parent !== undefined && entry.uuid !== parent)
            continue;
        const role = entry.type;
        if (role !== "assistant" && role !== "user") {
            if (parent !== undefined)
                parent = entry.parentUuid;
            continue;
        }
        if (entry.sessionId && entry.sessionId !== row.session)
            return;
        parent = entry.parentUuid;
        if (entry.isMeta || entry.isApiErrorMessage) {
            if (!reverse.length)
                return;
            continue;
        }
        const content = entry.message?.content;
        if (typeof content !== "string" && !Array.isArray(content))
            return;
        reverse.push({ role, content, id: entry.message.id });
    }
    // Never slice a prefix. The entire active chain must reproduce the source.
    const entries = reverse.reverse();
    // Normalization can erase entire messages. Never match an earlier tail
    // just because a new turn is still thinking or contains only reminders.
    const tail = entries.at(-1);
    if (!tail || !stripCcSystemReminders(normalize([tail])).length)
        return;
    const raw = entries.map(({ role, content }) => ({ role, content }));
    function match(input) {
        const parts = stripCcSystemReminders(normalize(input));
        if (parts.length === row.count && digest(parts) === row.source)
            return parts;
        const merged = [];
        const blocks = (c) => typeof c === "string" ? [{ type: "text", text: c }] : c;
        for (const message of parts) {
            const last = merged.at(-1);
            if (last && last.role === message.role) {
                last.content = [...blocks(last.content), ...blocks(message.content)];
            }
            else
                merged.push({ ...message });
        }
        if (merged.length === row.count && digest(merged) === row.source)
            return merged;
    }
    const exact = match(raw);
    if (exact)
        return exact;
    if (tail.role !== "assistant")
        return;
    let start = entries.length - 1;
    while (start && entries[start - 1].role === "assistant" && entries[start - 1].id === tail.id)
        start--;
    let text = "";
    for (const { content } of entries.slice(start)) {
        if (!Array.isArray(content))
            return;
        for (const part of content) {
            if (part?.type === "tool_use")
                return;
            if (part?.type === "text" && typeof part.text === "string")
                text = appendReplyText(text, part.text);
        }
    }
    const reply = transcriptReply(text);
    if (reply)
        return match([...raw.slice(0, start), reply]);
}
// One bit per canonical image, in ImageRefs traversal order (including tool
// results). No image data or server cache is needed to persist the selection.
// If the mask cannot represent the plan, replay still requires the full digest.
function referenceMask(messages, refs) {
    if (!refs.length)
        return "";
    const known = new Set(refs);
    const mask = Buffer.alloc(720);
    let i = 0;
    new ImageRefs().referenceAll(withoutSystem(messages), sha => {
        if (known.has(sha))
            mask[i >> 3] |= 1 << (i & 7);
        i++;
        return false;
    });
    return mask.subarray(0, Math.ceil(i / 8)).toString("base64");
}
function replayImages(messages, row) {
    const mask = Buffer.from(row.refMask, "base64");
    let i = 0;
    const plan = mask.length ? new ImageRefs().referenceAll(messages, () => !!(mask[i >> 3] & (1 << (i++ & 7)))) : { value: messages, refs: [] };
    if (row.dropped)
        plan.value = dropOldestImages(plan.value, Infinity, row.dropped).messages;
    return plan;
}
//# sourceMappingURL=final-retry.js.map