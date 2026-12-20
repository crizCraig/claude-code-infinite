/** Local final-index receipts. No transcript paths, credentials or message bytes on disk. */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { defaultProjectsDir, findTranscript } from "./transcript-usage.js";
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
    for (const { role, content } of messages) {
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
    active = new Set();
    // A successful activity retry must also suppress the same session's exit send.
    delivered = new Set();
    constructor(options, url, account) {
        this.account = account;
        this.projects = options.projects ?? defaultProjectsDir();
        this.queue = options.queue;
        this.backend = hash(url);
    }
    // Write before uploading: even a forced console close can lose the answer.
    async submit(session, agent, messages, limit, send) {
        let pending;
        try {
            const file = this.transcript(session, agent);
            if (file) {
                const body = messages[0]?.role === "system" ? messages.slice(1) : messages;
                const receipt = { session, agent, limit, account: this.account, backend: this.backend,
                    snapshot: snapshot(file), digest: digest(body), count: body.length,
                    attempts: 0, created: Date.now(), due: Date.now() + MINUTE };
                const key = this.key(receipt);
                if (this.delivered.has(key))
                    return true;
                const previous = this.read(key);
                if (previous && !this.expired(previous)) {
                    if (previous.due > Date.now() || this.active.has(key))
                        return false;
                    return this.attempt(previous, send);
                }
                this.write(key, receipt);
                pending = receipt;
            }
        }
        catch { /* Missing or read-only storage must never prevent the original call. */ }
        return pending ? this.attempt(pending, send, true) : accepted(await send());
    }
    /** One due upload per activity, with no persistent timer or shutdown extension. */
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
            if (this.active.has(key))
                continue;
            const row = this.read(key);
            if (!row || this.expired(row)) {
                remove(key);
                continue;
            }
            if (row.account !== this.account || row.backend !== this.backend || row.due > Date.now())
                continue;
            const file = this.transcript(row.session, row.agent);
            if (!file) {
                remove(key);
                continue;
            }
            try {
                if (snapshot(file) !== row.snapshot) {
                    remove(key);
                    continue;
                }
                const messages = await rebuild(file, row, signal, normalize);
                signal.throwIfAborted();
                if (!messages || snapshot(file) !== row.snapshot) {
                    remove(key);
                    continue;
                }
                const fresh = this.read(key);
                if (!fresh || fresh.due > Date.now() || fresh.snapshot !== row.snapshot)
                    continue;
                if (await this.attempt(fresh, () => send(messages, fresh))) {
                    this.delivered.add(key);
                    if (this.delivered.size > 64)
                        this.delivered.delete(this.delivered.values().next().value);
                }
                return;
            }
            catch {
                if (signal.aborted)
                    return;
                // A damaged or incomplete transcript cannot safely reproduce the request.
                remove(key);
            }
        }
    }
    async attempt(row, send, initial = false) {
        const key = this.key(row);
        if (!initial) {
            row.attempts++;
            row.due = Date.now() + this.delay(row);
            try {
                this.write(key, row);
            }
            catch {
                return false;
            }
        }
        this.active.add(key);
        let retry = true;
        let minimum = 0;
        try {
            const answer = await send();
            retry = !accepted(answer) && !["blocked", "below_threshold"].includes(answer?.index_reason ?? "");
            minimum = (answer?.index_retry_after_seconds ?? 0) * 1000;
            return accepted(answer);
        }
        catch (err) {
            const status = err?.status;
            retry = status === undefined || status >= 500;
            return false;
        }
        finally {
            this.active.delete(key);
            const current = this.read(key);
            if (current?.created === row.created && current.attempts === row.attempts) {
                if (!retry || this.expired(row))
                    remove(key);
                else {
                    row.due = Date.now() + Math.max(this.delay(row), Number.isFinite(minimum) ? minimum : 0);
                    try {
                        this.write(key, row);
                    }
                    catch { /* pre-upload receipt remains */ }
                }
            }
        }
    }
    delay(row) { return MINUTE * Math.min(120, 2 ** row.attempts); }
    expired(row) {
        return row.attempts >= MAX_RETRIES || Date.now() - row.created >= MAX_AGE;
    }
    transcript(session, agent) {
        if (!safeId.test(session) || (agent !== undefined && !safeId.test(agent)))
            return;
        return findTranscript(this.projects, session, agent);
    }
    key(row) {
        const key = hash(JSON.stringify([row.account, row.session, row.agent, row.snapshot, row.digest]));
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
                this.key(r) !== file)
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
        if (entry.isMeta || entry.isApiErrorMessage)
            continue;
        const content = entry.message?.content;
        if (typeof content !== "string" && !Array.isArray(content))
            return;
        reverse.push({ role, content });
    }
    const parts = stripCcSystemReminders(normalize(reverse.reverse()));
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
    for (const candidate of [parts, merged]) {
        const body = candidate.slice(0, row.count);
        if (body.length === row.count && digest(body) === row.digest)
            return body;
    }
}
//# sourceMappingURL=final-retry.js.map