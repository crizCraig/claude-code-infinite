/**
 * MemTree notice copy plus compatibility cleanup for legacy injected markers.
 *
 * Live notices are now rendered through Claude Code's display-only hooks (see
 * hooks.ts), never as Anthropic assistant content. The marker helpers and old
 * SSE/JSON rewriters remain exported so existing contaminated transcripts and
 * integrations can be cleaned safely. The marker is therefore a stable legacy
 * contract and must not change.
 */

import { randomUUID } from "node:crypto";
import { countedLink, type TreeLink } from "./tree-tokens.js";
import { StringDecoder } from "node:string_decoder";
import type { Message } from "./turns.js";
import { LINK_LABEL, linkLines, urlLine } from "./hooks.js";
import { UPGRADE_COMMAND, type UpdateAvailable } from "./update-check.js";

export const NOTICE_OPEN = "<cc-infinite-notice>";
export const NOTICE_CLOSE = "</cc-infinite-notice>";

export const COMPRESSED_NOTICE = "✓ MemTree · conversation optimized";

/**
 * The success line with the newest ready MemTree page for this conversation
 * appended, when the client has one it has not shown yet — plain text form
 * (monochrome rendering, docs, tests). The hook renderer styles the text and
 * leaves the URL bare so Claude Code's linkifier gets a clean link.
 */
/**
 * The success line with the conversation's size before and after
 * compression: `✓ MemTree · conversation optimized · ~861k → 426k tokens`.
 * Without both counts, or when "after" is not smaller, the plain line.
 */
export function compressedTotalsText(
  originalTokens: number | undefined,
  compressedTokens: number | undefined
): string {
  const ok = (n: number | undefined): n is number =>
    typeof n === "number" && Number.isFinite(n) && n > 0;
  if (!ok(originalTokens) || !ok(compressedTokens) || compressedTokens >= originalTokens) {
    return COMPRESSED_NOTICE;
  }
  return `${COMPRESSED_NOTICE} · ~${formatTokenCount(originalTokens)} → ${formatTokenCount(compressedTokens)} tokens`;
}

/** "861k", "1.3m": whole thousands, millions to one decimal. */
function formatTokenCount(tokens: number): string {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: tokens >= 1_000_000 ? 1 : 0,
  }).format(tokens).toLowerCase();
}

export function compressedNoticeText(page?: TreeLink): string {
  return page ? `${COMPRESSED_NOTICE}\n${urlLine(countedLink(page))}` : COMPRESSED_NOTICE;
}
/**
 * The trailer under a finished assistant message naming the newest MemTree
 * page for the conversation, plain-text form. The hook renderer styles the
 * label green the first time an index is shown and dim afterwards, with the
 * URL bare either way.
 */
export function memtreeTrailerText(page: TreeLink, note?: string): string {
  return linkLines(LINK_LABEL, countedLink(page), note);
}

/** Trailer qualifier: the index is built, but the conversation still fits the budget and went out whole. */
export const NOT_COMPRESSED_NOTE = "/memtree-compact to compact session";
/** @deprecated Present only to recognize old notice copy in callers/tests. */
export const MODEL_HIDDEN_NOTICE = "<model does not see this message>";
export const DEGRADED_NOTICE =
  "⚠ MemTree degraded — this turn ran uncompressed";
/** Repeated refusals of one lane while MemTree is slow (RefusalStreaks): Claude Code retries. */
export const SLOW_RETRY_NOTICE = "MemTree is slow to answer; retrying";
export const PAYMENT_REQUIRED_NOTICE =
  "⚠ MemTree is off — payment required (compression + indexing disabled). Run ccc to get your payment link.";
export const SLOW_FIRST_TOKEN_NOTICE =
  "✨ Something special is happening — please wait…";
/** Leads with the product name users installed (Claude Code Infinite), then the feature. */
export const STARTUP_NOTICE = "∞ Claude Code Infinite · MemTree memory on";

/**
 * Session-start banner delivered inside Claude Code via the SessionStart
 * hook's systemMessage. Styling mirrors the notice queue's conventions:
 * named-color SGR only, resetting foreground/intensity rather than issuing a
 * full reset, so surrounding renderer styles are preserved.
 *
 * Leading newlines are load-bearing: Claude Code renders a hook systemMessage
 * as `<hookName> says: <content>` on one line, so the first breaks the banner
 * off the label and the second leaves a blank line between them.
 */
export function startupNoticeText(
  color: boolean,
  update: UpdateAvailable | null = null,
  installedVersion: string | null = null
): string {
  const banner = color
    ? "\n\n\x1b[2m·─╼\x1b[22m \x1b[36m∞\x1b[39m \x1b[1mClaude Code Infinite\x1b[22m · " +
      "\x1b[32mMemTree memory on\x1b[39m \x1b[2m╾─·\x1b[22m"
    : `\n\n·─╼ ${STARTUP_NOTICE} ╾─·`;
  if (installedVersion) return `${banner}\n${updateInstalledNoticeText(installedVersion, color)}`;
  return update ? `${banner}\n${updateNoticeText(update, color)}` : banner;
}

/**
 * SessionStart banner for a paused session that runs as plain Claude Code
 * (paused-session.ts): MemTree is off for it, and how to turn it back on.
 */
export function memtreeOffNoticeText(
  color: boolean, updateLine: string | null = null, support: string | null = null
): string {
  // No link: the banner re-shows on /clear and resume for hours, past a link's hour.
  const how = support ?? "Restart ccc to subscribe and turn it back on.";
  const banner = color
    ? "\n\n\x1b[2m·─╼\x1b[22m \x1b[33mMemTree is off for this session\x1b[39m " +
      `\x1b[2m╾─·\x1b[22m\n${how}`
    : `\n\n·─╼ MemTree is off for this session ╾─·\n${how}`;
  return updateLine ? `${banner}\n${updateLine}` : banner;
}

/**
 * After a background install (auto-update.ts): the running session keeps its
 * version until ccc restarts. `✔ ccc 1.0.21 installed · restart ccc to use it`.
 */
export function updateInstalledNoticeText(version: string, color: boolean): string {
  const v = sanitizeNoticeDetail(version, 40);
  if (!color) return `✔ ccc ${v} installed · restart ccc to use it`;
  return `\x1b[32m✔ ccc ${v} installed\x1b[39m · \x1b[1mrestart ccc\x1b[22m to use it`;
}

/**
 * One line under the banner when npm has a newer release. Versions come from
 * the registry document and are re-validated here so a hostile or malformed
 * response can never inject terminal controls into the hook payload.
 */
export function updateNoticeText(update: UpdateAvailable, color: boolean): string {
  const latest = sanitizeNoticeDetail(update.latest, 40);
  const current = sanitizeNoticeDetail(update.current, 40);
  const command = sanitizeNoticeDetail(update.command ?? UPGRADE_COMMAND, 80);
  const plain = `• ccc ${latest} is available (you have ${current}) · ${command}`;
  if (!color) return plain;
  return (
    `\x1b[33m• ccc ${latest} is available\x1b[39m ` +
    `\x1b[2m(you have ${current})\x1b[22m · \x1b[1m${command}\x1b[22m`
  );
}

/** Make server-provided detail safe and compact before terminal rendering. */
export function sanitizeNoticeDetail(text: string, maxLength = 300): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function wrapNotice(text: string): string {
  return `${NOTICE_OPEN}${text}${NOTICE_CLOSE}`;
}

const NOTICE_SPAN_RE = new RegExp(
  `${escapeRegExp(NOTICE_OPEN)}[\\s\\S]*?${escapeRegExp(NOTICE_CLOSE)}`,
  "g"
);
const NOTICE_CAPTURE_RE = new RegExp(
  `${escapeRegExp(NOTICE_OPEN)}([\\s\\S]*?)${escapeRegExp(NOTICE_CLOSE)}`,
  "g"
);
const LEGACY_NOTICE_PREFIXES = [
  "MemTree working - conversation consolidated",
  "⚠ MemTree degraded",
  "⚠ MemTree is off",
  "✨ Something special is happening",
];

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Remove every complete <cc-infinite-notice>…</cc-infinite-notice> span, keeping surrounding text. */
export function exciseNoticeSpans(text: string): string {
  return text.replace(NOTICE_SPAN_RE, "");
}

/** Targeted cleanup for system text, where users may legitimately quote tags. */
export function exciseKnownLegacyNoticeSpans(text: string): string {
  return text.replace(NOTICE_CAPTURE_RE, (whole, inner: string) =>
    LEGACY_NOTICE_PREFIXES.some((prefix) => inner.startsWith(prefix)) ? "" : whole
  );
}

/**
 * At least one complete marker span — exact envelope, or a notice CC merged
 * into surrounding text. Works on any raw text (a block's text, a whole
 * transcript line or file); a bare open tag with no close never matches.
 */
export function containsNoticeSpan(text: string): boolean {
  const open = text.indexOf(NOTICE_OPEN);
  return open !== -1 && text.indexOf(NOTICE_CLOSE, open) !== -1;
}

interface SanitizedContent {
  content: any;
  stripped: boolean;
  empty: boolean;
}

function sanitizeContent(content: any, knownLegacyOnly = false): SanitizedContent {
  const excise = knownLegacyOnly
    ? exciseKnownLegacyNoticeSpans
    : exciseNoticeSpans;
  if (typeof content === "string") {
    const cleaned = excise(content);
    if (cleaned === content) {
      return { content, stripped: false, empty: false };
    }
    return { content: cleaned, stripped: true, empty: cleaned.trim() === "" };
  }

  if (!Array.isArray(content)) {
    return { content, stripped: false, empty: false };
  }

  let stripped = false;
  const kept: any[] = [];
  for (const part of content) {
    if (typeof part === "string" && excise(part) !== part) {
      stripped = true;
      const cleaned = excise(part);
      if (cleaned.trim() !== "") kept.push(cleaned);
      continue;
    }
    if (
      part &&
      typeof part === "object" &&
      part.type === "text" &&
      typeof part.text === "string" &&
      excise(part.text) !== part.text
    ) {
      stripped = true;
      const cleaned = excise(part.text);
      if (cleaned.trim() !== "") kept.push({ ...part, text: cleaned });
      continue;
    }
    kept.push(part); // untouched blocks retain object identity/signatures
  }
  return stripped
    ? { content: kept, stripped: true, empty: kept.length === 0 }
    : { content, stripped: false, empty: false };
}

/**
 * Strip pass: remove legacy injected notice content from request history.
 * Runs on EVERY /v1/messages and count_tokens body, on all paths, before the
 * dedupe hash. Complete marker spans are removed from legacy assistant/system
 * content, while human user messages are left byte-verbatim even if they quote
 * the envelope. Bare/incomplete tags are left untouched. Untouched blocks survive byte-identical to what Anthropic
 * produced (important for replayed thinking-block signatures); a text block
 * that merely CONTAINS the marker span (e.g. CC merged adjacent text blocks)
 * has the span excised and the surrounding text kept — any block containing
 * the marker is proxy-contaminated by definition, so byte-identity doesn't
 * apply. Returns the original array untouched when nothing matches, so
 * unmodified bodies stay verbatim.
 */
export function stripNoticeBlocks(messages: Message[]): {
  messages: Message[];
  stripped: boolean;
} {
  let stripped = false;
  const out: Message[] = [];
  for (const msg of messages) {
    if (msg?.role !== "assistant" && msg?.role !== "system") {
      out.push(msg);
      continue;
    }
    const cleaned = sanitizeContent(msg?.content, msg?.role === "system");
    if (!cleaned.stripped) {
      out.push(msg);
      continue;
    }
    stripped = true;
    if (!cleaned.empty) out.push({ ...msg, content: cleaned.content });
  }
  return stripped ? { messages: out, stripped } : { messages, stripped };
}

/** Remove legacy complete marker spans from Anthropic's top-level system value. */
export function stripNoticeSystem(system: any): {
  system: any;
  stripped: boolean;
} {
  const cleaned = sanitizeContent(system, true);
  if (!cleaned.stripped) return { system, stripped: false };
  return {
    system: cleaned.empty ? undefined : cleaned.content,
    stripped: true,
  };
}

// ---------------------------------------------------------------------------
// SSE machinery
// ---------------------------------------------------------------------------

function sseEvent(type: string, data: Record<string, any>): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** content_block_start/delta/stop triple for a plain text block. */
export function textBlockEvents(index: number, text: string): string {
  return (
    sseEvent("content_block_start", {
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    }) +
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text },
    }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index })
  );
}

/**
 * Claude Code keeps at most this many characters of a recap (the joined text
 * of the reply), truncating the end. Checked against Claude Code 2.1.278.
 */
export const RECAP_MAX_CHARS = 400;

/**
 * The recap's link line, or undefined when it would not fit under Claude
 * Code's cap and would come back clipped mid-URL.
 *
 * Ends with a newline: for its first few recaps Claude Code appends
 * " (disable recaps in /config)" to the recap text, which would otherwise land
 * on the URL's line and read as part of the MemTree note.
 */
export function recapLinkText(
  link: TreeLink,
  streamedTextChars: number,
  note?: string
): string | undefined {
  const available = RECAP_MAX_CHARS - streamedTextChars;
  const text = `\n${linkLines(LINK_LABEL, countedLink(link), note)}\n`;
  if (text.length <= available) return text;
  const plain = `\n${linkLines(LINK_LABEL, link.url, note)}\n`;
  return plain.length <= available ? plain : undefined;
}

/** content_block_start/delta/stop triple for a notice text block. */
export function noticeBlockEvents(index: number, noticeText: string): string {
  return (
    sseEvent("content_block_start", {
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    }) +
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index,
      delta: { type: "text_delta", text: wrapNotice(noticeText) },
    }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index })
  );
}

/**
 * Fabricated stream prelude for the mid-stall case: a synthetic message_start
 * plus the notice as content block 0. Upstream's real events follow with its
 * message_start dropped and indexes shifted +1 (SseNoticeRewriter). Cost we
 * accept: upstream message_start carried input-token usage, which is lost —
 * message_delta usage at end of turn still passes through.
 */
export function fabricatedPrelude(model: string, noticeText: string): string {
  return (
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: `msg_ccinfinite_${randomUUID()}`,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }) + noticeBlockEvents(0, noticeText)
  );
}

export interface SseRewriteOptions {
  /** Drop upstream message_start and shift content block indexes (prelude case). */
  renumberBy?: number;
  /** Insert this notice after leading thinking, before the first response block. */
  beforeResponseNotice?: string;
  /** Inject this notice before the final message_delta/message_stop. */
  endOfTurnNotice?: string;
  /**
   * Inject this text, verbatim (no notice marker), as a final text block
   * before message_delta/message_stop. Called once, with the number of text
   * characters the response streamed so far; returning undefined skips it.
   */
  endOfTurnText?: (streamedTextChars: number) => string | undefined;
  /**
   * Diagnostics observer: called with every parsed upstream event's data
   * object BEFORE any rewriting (so it sees message_start even when the
   * prelude drops it, and original block indexes). Exceptions are swallowed —
   * observation must never affect the stream.
   */
  onEvent?: (data: any) => void;
}

/**
 * Incremental SSE event rewriter. Feed raw upstream bytes with push(); write
 * the returned string to the client. Events we don't modify pass through as
 * their original bytes.
 */
export class SseNoticeRewriter {
  private decoder = new StringDecoder("utf8");
  private buf = "";
  private maxIndexSeen = -1;
  private injectedResponseNotice = false;
  private injectedEndNotice = false;
  private injectedEndText = false;
  private streamedTextChars = 0;

  constructor(private opts: SseRewriteOptions) {}

  push(chunk: Buffer): string {
    this.buf += this.decoder.write(chunk);
    let out = "";
    while (true) {
      const lfSep = this.buf.indexOf("\n\n");
      const crlfSep = this.buf.indexOf("\r\n\r\n");
      if (lfSep === -1 && crlfSep === -1) break;

      const useCrlf = crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep);
      const sep = useCrlf ? crlfSep : lfSep;
      const frameEnd = sep + (useCrlf ? 4 : 2);
      const rawEvent = this.buf.slice(0, frameEnd);
      this.buf = this.buf.slice(frameEnd);
      out += this.transformEvent(rawEvent);
    }
    return out;
  }

  /** Anything buffered after the stream ends (normally empty). */
  flush(): string {
    const rest = this.buf + this.decoder.end();
    this.buf = "";
    return rest;
  }

  private transformEvent(rawEvent: string): string {
    const fields: string[] = [];
    let eventName: string | undefined;
    for (const line of rawEvent.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      if (field !== "data" && field !== "event") continue;
      // SSE strips at most one space after the colon.
      const value = colon < 0 ? "" : line.slice(colon + (line[colon + 1] === " " ? 2 : 1));
      if (field === "data") fields.push(value);
      else eventName = value;
    }
    if (!fields.length) return rawEvent; // comment/ping-only frame

    let data: any;
    try {
      data = JSON.parse(fields.join("\n"));
    } catch {
      return rawEvent;
    }
    const type = data?.type;

    if (this.opts.onEvent) {
      try {
        // The SSE event name wins over a missing or conflicting payload type.
        // Only the observer sees that override, never the rewriter or client.
        const override = eventName && eventName !== type && data && typeof data === "object";
        this.opts.onEvent(override ? { ...data, type: eventName } : data);
      } catch {
        // observer must never break the stream
      }
    }
    // Joining data fields is for observation only. Preserve multiline frames verbatim.
    if (fields.length > 1) return rawEvent;

    if (
      type === "content_block_delta" &&
      data.delta?.type === "text_delta" &&
      typeof data.delta.text === "string"
    ) {
      this.streamedTextChars += data.delta.text.length;
    }

    const baseShift = this.opts.renumberBy ?? 0;
    if (baseShift && type === "message_start") return ""; // fabricated prelude sent ours

    const isContentEvent =
      type === "content_block_start" ||
      type === "content_block_delta" ||
      type === "content_block_stop";
    if (isContentEvent && typeof data.index === "number") {
      const originalIndex = data.index;
      const insertResponseNotice =
        type === "content_block_start" &&
        this.opts.beforeResponseNotice !== undefined &&
        !this.injectedResponseNotice &&
        !isThinkingBlock(data.content_block);

      if (insertResponseNotice) this.injectedResponseNotice = true;

      const shift = baseShift + (this.injectedResponseNotice ? 1 : 0);
      if (shift) data.index = originalIndex + shift;
      if (data.index > this.maxIndexSeen) this.maxIndexSeen = data.index;

      const transformed = shift ? sseEvent(type, data) : rawEvent;
      if (insertResponseNotice) {
        const noticeIndex = originalIndex + baseShift;
        if (noticeIndex > this.maxIndexSeen) this.maxIndexSeen = noticeIndex;
        return (
          noticeBlockEvents(noticeIndex, this.opts.beforeResponseNotice!) +
          transformed
        );
      }
      return transformed;
    }

    if (type === "message_delta" || type === "message_stop") {
      let notices = "";

      // A max-token response can end after thinking without ever starting an
      // answer/tool block. Still surface compression success, after thinking.
      if (
        this.opts.beforeResponseNotice !== undefined &&
        !this.injectedResponseNotice
      ) {
        this.injectedResponseNotice = true;
        const noticeIndex = Math.max(this.maxIndexSeen + 1, baseShift);
        this.maxIndexSeen = noticeIndex;
        notices += noticeBlockEvents(
          noticeIndex,
          this.opts.beforeResponseNotice
        );
      }

      if (this.opts.endOfTurnNotice && !this.injectedEndNotice) {
        this.injectedEndNotice = true;
        const noticeIndex = this.maxIndexSeen + 1;
        this.maxIndexSeen = noticeIndex;
        notices += noticeBlockEvents(noticeIndex, this.opts.endOfTurnNotice);
      }

      if (this.opts.endOfTurnText && !this.injectedEndText) {
        this.injectedEndText = true;
        let text: string | undefined;
        try {
          text = this.opts.endOfTurnText(this.streamedTextChars);
        } catch {
          text = undefined; // a formatter must never break the stream
        }
        if (text) {
          const index = this.maxIndexSeen + 1;
          this.maxIndexSeen = index;
          notices += textBlockEvents(index, text);
        }
      }

      if (notices) return notices + rawEvent;
    }

    return rawEvent;
  }
}

function isThinkingBlock(part: any): boolean {
  return part?.type === "thinking" || part?.type === "redacted_thinking";
}

/**
 * Non-streaming success responses: insert a notice after any leading thinking
 * blocks and before the answer/tool content. Keeping the real answer last is
 * important for `claude -p --output-format json`, which reports the last text
 * block as `.result`.
 */
export function insertNoticeBeforeResponseContent(
  body: Buffer,
  noticeText: string
): Buffer | null {
  try {
    const json = JSON.parse(body.toString("utf-8"));
    if (json?.type !== "message" || !Array.isArray(json.content)) return null;
    const firstResponsePart = json.content.findIndex(
      (part: any) => !isThinkingBlock(part)
    );
    const index = firstResponsePart === -1 ? json.content.length : firstResponsePart;
    json.content.splice(index, 0, { type: "text", text: wrapNotice(noticeText) });
    return Buffer.from(JSON.stringify(json), "utf-8");
  } catch {
    return null;
  }
}

/**
 * Non-streaming responses: append the notice text block to the JSON body's
 * `content`. Returns null if the body isn't the expected shape (caller sends
 * the original bytes unmodified).
 */
export function appendNoticeToJsonBody(
  body: Buffer,
  noticeText: string
): Buffer | null {
  try {
    const json = JSON.parse(body.toString("utf-8"));
    if (json?.type !== "message" || !Array.isArray(json.content)) return null;
    json.content.push({ type: "text", text: wrapNotice(noticeText) });
    return Buffer.from(JSON.stringify(json), "utf-8");
  } catch {
    return null;
  }
}

/** In-stream error frame for failures after a fabricated prelude has been sent. */
export function sseErrorEvent(message: string): string {
  return sseEvent("error", {
    type: "error",
    error: { type: "api_error", message },
  });
}
