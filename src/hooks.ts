/**
 * Display-only Claude Code hook support for MemTree notices.
 *
 * Notices must never be represented as Anthropic assistant content: Claude
 * Code can reuse that content for hidden requests such as away recaps. Modern
 * Claude Code releases provide MessageDisplay, whose output changes only the
 * rendered delta. Stop's top-level systemMessage is the fallback for turns
 * that never render text (for example, a tool-only response).
 */

import { CLAUDE_PID_HEADER } from "./host-session.js";
import { countedLink, type TreeLink } from "./tree-tokens.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The resume-guidance hook's path (resume-guidance.ts): the notice hook's secret path plus this. */
export const RESUME_GUIDANCE_HOOK_SUFFIX = "/resume-guidance";
/**
 * The print-mode project-trees hook's path (project-trees.ts): the notice hook's secret
 * path plus this. It answers a session's first UserPromptSubmit with only the
 * earlier-sessions block, never a user-facing line.
 */
export const PROJECT_TREES_HOOK_SUFFIX = "/project-trees";
/** The PostToolUse(Agent|Task) hook's path (subagent-hint.ts): notice path plus this. */
export const SUBAGENT_RESULT_HOOK_SUFFIX = "/subagent-result";

/** PostToolUse on a subagent call (Agent|Task), answered with SUBAGENT_RESULT_HINT. */
function subagentResultHook(hookUrl: string): Record<string, unknown> {
  return {
    matcher: "Agent|Task",
    hooks: [{ type: "http", url: `${hookUrl}${SUBAGENT_RESULT_HOOK_SUFFIX}`, timeout: 5 }],
  };
}

export const MESSAGE_DISPLAY_MIN_VERSION = "2.1.166";
/** Trailer labels; kept here so hooks.ts stays free of notices.ts imports. */
export const TRAILER_LABEL = "• MemTree ·";
/** Label on a line that carries a MemTree page link. */
export const LINK_LABEL = "• MemTree";
/** What the link is, said next to the label when a tree is news. */
export const LINK_DESCRIPTION = "this session's memory map";
/**
 * The one-time notice for a session's first tree: set apart from the routine
 * link (leaf, bold) and saying in one line why it is worth opening. Kept short
 * enough to fit 80 columns after Claude Code's "Stop says: " label.
 */
export const FIRST_TREE_TITLE = "🌿 First MemTree ready";
export const FIRST_TREE_VALUE = "a searchable map of this session so far";
/** Added under the first tree a user ever sees: what to do with it. */
export const FIRST_EVER_HINT =
  "Open it, or paste the link to any agent to give it this session's context";

/**
 * Closes every URL line. Terminal linkifiers run a bare URL into whatever is
 * drawn right after it when the row joins the next one: a URL that ended a
 * hook's output once opened as `…/m/<id>` plus Claude Code's prompt border
 * (`────…❯`). A space always ends the URL, and a visible mark after it
 * survives Claude Code trimming trailing whitespace and newlines.
 */
export const URL_END = " ↗";

/** An indented line carrying one URL (bare or OSC 8), closed by URL_END. */
export function urlLine(url: string, lead = ""): string {
  return `  ${lead}${url}${URL_END}`;
}

/**
 * A MemTree link notice: the label (and note, if any) on the first line and
 * the URL, indented, on the next, so a long URL wraps on its own rather than
 * dragging the label or note onto a second line. Label and note come
 * pre-styled; the URL stays bare for the terminal's linkifier, closed by
 * URL_END so it is never the last thing in the output.
 */
export function linkLines(label: string, url: string, note?: string): string {
  return `${label}${note ? ` · ${note}` : ""}\n${urlLine(url)}`;
}
export const DEFAULT_NOTICE_TTL_MS = 60 * 60 * 1000;
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_DEFAULT_FOREGROUND = "\x1b[39m";
const ANSI_DIM = "\x1b[2m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_NORMAL_INTENSITY = "\x1b[22m";
const STARTUP_NOTICE_FILE = "startup-notice.json";
const RESUME_RELAY_FILE = "resume-link.mjs";
/**
 * `/memtree`: list the MemTree commands. The link label reads `/memtree` as a
 * hint, and typing it exactly must not dead-end in "Unknown command".
 */
export const MEMTREE_HELP_COMMAND = "memtree";
/** The session plugin's name, which prefixes its commands in Claude Code's menu. */
export const SESSION_PLUGIN_NAME = "ccc";
/** `/memtree-view`: open this session's MemTree page and print its link. */
export const MEMTREE_VIEW_COMMAND = "memtree-view";
/**
 * `/memtree-compact [tokens|off]`: compact this session on its next message
 * and keep that compressed history until the budget is reached again.
 */
export const MEMTREE_COMPACT_COMMAND = "memtree-compact";
const UNAVAILABLE_BODY =
  "Reply with exactly this one line and nothing else: \"MemTree commands couldn't be answered here (ccc proxy not reached).\"\n";
/**
 * Listed in the slash-command menu. The proxy answers each one from the
 * UserPromptSubmit hook and blocks it, so no model turn runs; a body only
 * runs if that hook could not answer (proxy gone).
 */
const SESSION_COMMANDS: Record<string, string> = {
  [MEMTREE_HELP_COMMAND]:
    "---\ndescription: List the MemTree commands (/memtree-view, /memtree-compact) and the usage dashboard link\n---\n" + UNAVAILABLE_BODY,
  [MEMTREE_VIEW_COMMAND]:
    "---\ndescription: Open this session's MemTree page in your browser and show its link\n---\n" + UNAVAILABLE_BODY,
  [MEMTREE_COMPACT_COMMAND]:
    "---\ndescription: Compact this session with MemTree now and keep the compressed history (optional token target, or off)\n" +
    "argument-hint: [tokens | off]\n---\n" + UNAVAILABLE_BODY,
};

/**
 * The arguments of a submitted `/<name>` (bare or `/ccc:`-qualified), or
 * undefined when the prompt is not that command.
 */
export function sessionCommandArgs(prompt: string, name: string): string | undefined {
  // Bare `/memtree-view` or this plugin's own `/ccc:memtree-view`; another
  // plugin's command of the same name is not ours to answer.
  const match = new RegExp(`^/(?:${SESSION_PLUGIN_NAME}:)?${name}(?:\\s+(.*))?$`, "s").exec(prompt.trim());
  return match ? (match[1] ?? "").trim() : undefined;
}

export function isMemtreeViewCommand(prompt: string): boolean {
  return sessionCommandArgs(prompt, MEMTREE_VIEW_COMMAND) !== undefined;
}

/**
 * Relays the SessionStart hook input (stdin) to the proxy's hook URL (argv)
 * and prints the proxy's JSON answer, if any. Always exits 0 with no output
 * on failure: a missing link must never surface as a hook error.
 */
// CLAUDE_PID: Claude Code sets it for hook commands; the proxy uses it to tell its own
// Claude Code's session starts from a teammate process's (host-session.ts).
const RESUME_RELAY_SOURCE = `let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", async () => {
  try {
    const res = await fetch(process.argv[2], {
      method: "POST",
      headers: { "content-type": "application/json",
        "${CLAUDE_PID_HEADER}": process.env.CLAUDE_PID || "" },
      body: input,
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 200) process.stdout.write(await res.text());
  } catch {}
});
`;

type NoticeText = string | (() => string);
/**
 * Resolves the link appended to the success line for a session at claim
 * time, or undefined when there is none. Evaluated lazily so the newest
 * value (for example a MemTree page whose index finished during the tool
 * loop) is what the user sees. The link is rendered unstyled after the
 * styled text: Claude Code linkifies bare URLs and would swallow a trailing
 * SGR reset into the link text.
 */
type LinkResolver = (sessionId: string | undefined) => SuccessLink | NoticePage | undefined;

/** A link to show on the success line, shown once per distinct `key`. */
export interface SuccessLink {
  link: string;
  /** What makes this link news — e.g. the index it stands for, not its URL. */
  key: string;
  /**
   * A short hint shown after the link, e.g.
   * "not used to compress this session" when the turn behind the page was
   * passed through whole.
   */
  note?: string;
}

export type NoticePage = Omit<SuccessLink, "link"> & TreeLink;

function noticePage(input: SuccessLink | NoticePage): NoticePage {
  if ("url" in input) return input;
  return { key: input.key, url: input.link, note: input.note };
}

/**
 * Introduces the first tree of each session (see FIRST_TREE_TITLE). Answers
 * whether this is the user's first tree ever, and hears when the intro was
 * shown. Failures never break a hook.
 */
export interface FirstTreeIntro {
  isFirstEver(sessionId: string | undefined): boolean;
  markShown(sessionId: string | undefined): void;
}

/**
 * Where the trailer (`• MemTree · <link>`) is shown: under every finished
 * assistant message (with Stop as the fallback for a turn that rendered no
 * text), or on Stop only, once per turn.
 */
export type TrailerPlacement = "message" | "stop" | "turn";

interface ColorCapableStream {
  hasColors?: (count?: number, env?: NodeJS.ProcessEnv) => boolean;
}

/** Respect explicit monochrome settings and Node's platform color detection. */
export function terminalSupportsColor(
  env: NodeJS.ProcessEnv = process.env,
  stream: ColorCapableStream = process.stdout
): boolean {
  if (Object.prototype.hasOwnProperty.call(env, "NO_COLOR")) return false;
  if (env.TERM?.toLowerCase() === "dumb") return false;
  try {
    if (typeof stream.hasColors === "function") {
      return stream.hasColors(8, env);
    }
  } catch {
    // Unknown/custom stream: Claude Code itself still handles standard SGR.
  }
  return true;
}

/** Evaluated in the proxy's terminal, not the hook relay's piped stdout. */
export function terminalSupportsHyperlinks(
  env: NodeJS.ProcessEnv = process.env,
  stream: { isTTY?: boolean } = process.stdout
): boolean {
  if (stream.isTTY !== true || Object.prototype.hasOwnProperty.call(env, "NO_COLOR")) return false;
  if (env.TERM === "dumb" || /^(screen|tmux)(-|$)/.test(env.TERM ?? "")) return false;
  if (env.TERMINAL_EMULATOR === "JetBrains-JediTerm") return true;
  // Terminals with OSC 8 support that identify themselves in the environment.
  if (["ghostty", "WezTerm", "vscode"].includes(env.TERM_PROGRAM ?? "")) return true;
  if (env.TERM === "xterm-kitty" || env.TERM === "xterm-ghostty") return true;
  if (env.WT_SESSION) return true; // Windows Terminal
  if (env.TERM_PROGRAM === "iTerm.app") {
    const match = /^(\d+)\.(\d+)/.exec(env.TERM_PROGRAM_VERSION ?? "");
    return !!match && (Number(match[1]) > 3 || (Number(match[1]) === 3 && Number(match[2]) >= 1));
  }
  // Apple Terminal and unknown terminals retain a plain, detectable URL.
  return false;
}

interface PendingNoticePart {
  text: NoticeText;
  onDelivered?: () => void;
}

interface PendingNotice {
  createdAt: number;
  promptId?: string;
  prefix?: PendingNoticePart;
  suffix?: PendingNoticePart;
}

export interface MessageDisplayHookInput {
  hook_event_name: "MessageDisplay";
  session_id: string;
  turn_id: string;
  message_id: string;
  index: number;
  final: boolean;
  delta: string;
  prompt_id?: string;
  agent_id?: string;
}

export interface StopHookInput {
  hook_event_name: "Stop" | "StopFailure";
  session_id: string;
  stop_hook_active?: boolean;
  prompt_id?: string;
  agent_id?: string;
}

export interface UserPromptSubmitHookInput {
  hook_event_name: "UserPromptSubmit";
  session_id: string;
  prompt: string;
  prompt_id?: string;
  agent_id?: string;
}

export interface SubagentLifecycleHookInput {
  hook_event_name: "SubagentStart" | "SubagentStop";
  session_id: string;
  agent_id: string;
  agent_type?: string;
  prompt_id?: string;
}

export interface SessionStartHookInput {
  hook_event_name: "SessionStart";
  session_id: string;
  /** "startup" | "resume" | "clear" | "compact" | "fork". */
  source?: string;
  /** The session's JSONL transcript (model-context.ts reads its notices on resume). */
  transcript_path?: string;
  agent_id?: string;
  prompt_id?: string;
}

/**
 * The proxy path of the PreCompact hook. Unlike the other hooks' path it
 * carries no token: Claude Code prints this URL with a blocked or finished
 * /compact. The proxy accepts only PreCompact on it, which can at most block
 * one /compact.
 */
export const PRECOMPACT_HOOK_PATH = "/_ccc/hooks/precompact";

/** Before Claude Code compacts; "manual" is a typed /compact (model-context.ts). */
export interface PreCompactHookInput {
  hook_event_name: "PreCompact";
  session_id: string;
  /** "manual" | "auto". */
  trigger: string;
  agent_id?: string;
}

export type NoticeHookInput =
  | MessageDisplayHookInput
  | StopHookInput
  | UserPromptSubmitHookInput
  | SubagentLifecycleHookInput
  | SessionStartHookInput
  | PreCompactHookInput;

export type MessageDisplayHookOutput = {
  hookSpecificOutput: {
    hookEventName: "MessageDisplay";
    displayContent: string;
  };
};

export type StopHookOutput = { systemMessage: string };
export type NoticeHookOutput = MessageDisplayHookOutput | StopHookOutput;

/**
 * Single-session delivery queue. Claude Code serializes main-thread turns, so
 * one replaceable pending notice is sufficient. A new user request clears any
 * stale notice; tool-result requests deliberately do not.
 */
export class NoticeDeliveryQueue {
  private pending: PendingNotice | null = null;
  private link: LinkResolver | null = null;
  /** Key of the last link shown; the same key is not repeated. */
  private readonly delivered = new Map<string | undefined, {
    link?: string; trailer?: string; trailerUrl?: string; successPage?: string; shown: boolean;
  }>();
  private trailer: LinkResolver | null = null;
  private trailerPlacement: TrailerPlacement = "message";
  private firstTreeIntro: FirstTreeIntro | null = null;
  /** Key of the last trailer shown; a different key is announced as new. */

  constructor(
    private readonly ttlMs = DEFAULT_NOTICE_TTL_MS,
    private readonly now: () => number = Date.now,
    private readonly color = terminalSupportsColor()
  ) {}

  /** Replace stale delivery state when a new main human prompt is submitted. */
  clearForUserRequest(): void {
    this.pending = null;
  }

  /**
   * Install the per-session link that rides the success line, shown once per
   * change: `<success text> · <link>`. Unlike prefix/suffix notices it is
   * not per-prompt; it describes the conversation's current state whenever a
   * success line is next shown.
   */
  setLink(resolve: LinkResolver | null): void {
    this.link = resolve;
  }

  /**
   * The link line for a resumed session, shown by the SessionStart hook
   * before any new turn. Marks the key as shown, so the next trailer under a
   * message renders dim (unchanged) rather than green (new).
   */
  resumeLine(input: SuccessLink | NoticePage, sessionId?: string): string {
    const link = noticePage(input);
    this.deliveryFor(sessionId).trailer = link.key;
    this.deliveryFor(sessionId).trailerUrl = link.url;
    this.deliveryFor(sessionId).link = link.key;
    return this.linkNotice(this.newLinkLabel(), link);
  }

  /** Whether the next success line would carry a link not shown before. */
  linkPending(sessionId: string | undefined): boolean {
    return this.resolveLink(sessionId) !== undefined;
  }

  /**
   * Install the trailer: the newest link for the session, shown after every
   * message (or on every Stop), the first time under a new `key` marked as
   * new. Not once-per-key like the success-line link: the point is that the
   * link is always at the bottom of the screen.
   */
  setTrailer(
    resolve: LinkResolver | null,
    placement: TrailerPlacement = "message"
  ): void {
    this.trailer = resolve;
    this.trailerPlacement = placement;
  }

  /**
   * Announce the first link a session shows with the one-time first-tree
   * notice instead of the routine trailer. Off (null) by default.
   */
  setFirstTreeIntro(intro: FirstTreeIntro | null): void {
    this.firstTreeIntro = intro;
  }

  queuePrefix(
    text: NoticeText,
    onDelivered?: () => void,
    promptId?: string
  ): void {
    this.pending = {
      createdAt: this.now(),
      promptId,
      prefix: { text, onDelivered },
    };
  }

  /** Returns a handle that `cancel` takes to withdraw this notice undelivered. */
  queueSuffix(
    text: NoticeText,
    onDelivered?: () => void,
    promptId?: string
  ): object {
    this.pending = {
      createdAt: this.now(),
      promptId,
      suffix: { text, onDelivered },
    };
    return this.pending;
  }

  /** Whether a notice for `promptId` (or for any prompt) is queued and undelivered. */
  hasPending(promptId?: string): boolean {
    const pending = this.freshPending();
    return pending !== null && this.promptMatches(pending, promptId);
  }

  /** Whether `handle` (from queueSuffix) is the notice still waiting. */
  pendingIs(handle: object | undefined): boolean {
    return handle !== undefined && this.freshPending() === handle;
  }

  /** Withdraw a queued notice that is still pending; a newer one is kept. */
  cancel(handle: object | undefined): void {
    if (handle !== undefined && this.pending === handle) this.pending = null;
  }

  /**
   * Claim eligible notice parts atomically for one hook invocation. Subagent
   * hooks share the plugin but must never consume the main turn's notice.
   */
  claim(input: NoticeHookInput, statusLineShows?: (url: string) => boolean): NoticeHookOutput | null {
    if (input.agent_id !== undefined) return null;
    if (input.hook_event_name === "MessageDisplay") {
      return this.claimForDisplay(input);
    }
    if (input.hook_event_name !== "Stop") return null;

    const pending = this.freshPending();
    const matched =
      pending && this.promptMatches(pending, input.prompt_id) ? pending : null;
    const prefix = matched?.prefix;
    const suffix = matched?.suffix;
    // Mark the success link before considering a same-key turn trailer.
    const success = prefix ? this.renderSuccess(prefix, input.session_id) : undefined;
    // Stop is the turn's last hook: the trailer lands here when the turn
    // rendered no message to carry it ("message"), or always ("stop").
    const trailerDue =
      this.trailerPlacement !== "message" || !this.deliveryFor(input.session_id).shown;
    const trailer = trailerDue ? this.renderTrailer(input.session_id, statusLineShows) : undefined;
    this.deliveryFor(input.session_id).shown = false;
    delete this.deliveryFor(input.session_id).successPage;
    if (!prefix && !suffix && trailer === undefined) return null;
    if (prefix || suffix) this.pending = null;
    markDelivered(prefix);
    markDelivered(suffix);
    const lines: string[] = [];
    if (success !== undefined) lines.push(success);
    if (suffix) lines.push(this.styleWarning(resolveNoticeText(suffix)));
    if (trailer !== undefined) lines.push(trailer);
    return {
      systemMessage: lines.join("\n"),
    };
  }

  private claimForDisplay(
    input: MessageDisplayHookInput
  ): NoticeHookOutput | null {
    const pending = this.freshPending();
    const matched =
      pending && this.promptMatches(pending, input.prompt_id) ? pending : null;
    const prefix = matched && input.index === 0 ? matched.prefix : undefined;
    const suffix = matched && input.final ? matched.suffix : undefined;
    const trailer =
      input.final && this.trailerPlacement === "message"
        ? this.renderTrailer(input.session_id)
        : undefined;
    if (trailer !== undefined) this.deliveryFor(input.session_id).shown = true;
    if (!prefix && !suffix && trailer === undefined) return null;

    // Remove before callbacks or response construction so a reentrant/parallel
    // Stop hook cannot deliver the same notice a second time.
    if (prefix) delete matched!.prefix;
    if (suffix) delete matched!.suffix;
    if (matched) this.dropIfEmpty(matched);
    markDelivered(prefix);
    markDelivered(suffix);

    let displayContent = input.delta;
    if (prefix) {
      // MessageDisplay exposes text rather than a structured style token.
      // Standard named-color SGR is interpreted by Claude Code on every
      // supported terminal (and stripped cleanly in monochrome/NO_COLOR).
      // Reset foreground only so surrounding renderer styles are preserved.
      const styled = this.renderSuccess(prefix, input.session_id);
      // A blank line under the link keeps the answer from crowding it.
      const gap = styled.includes("\n") && displayContent ? "\n" : "";
      displayContent = `${styled}\n${gap}${displayContent}`;
    }
    if (suffix) {
      const separator = displayContent && !displayContent.endsWith("\n") ? "\n" : "";
      const styled = this.styleWarning(resolveNoticeText(suffix));
      displayContent = `${displayContent}${separator}${styled}`;
    }
    if (trailer !== undefined) {
      // A blank line keeps the trailer apart from the answer above it.
      const separator = displayContent && !displayContent.endsWith("\n") ? "\n" : "";
      displayContent = `${displayContent}${separator}\n${trailer}`;
    }
    return {
      hookSpecificOutput: {
        hookEventName: "MessageDisplay",
        displayContent,
      },
    };
  }

  private promptMatches(
    pending: PendingNotice,
    promptId: string | undefined
  ): boolean {
    return (
      pending.promptId === undefined ||
      promptId === undefined ||
      pending.promptId === promptId
    );
  }

  private styleSuccess(text: string): string {
    return this.style(text, ANSI_GREEN);
  }

  /** Warning text styled as a queued warning would be, for direct hook replies. */
  warningText(text: string): string {
    return this.styleWarning(text);
  }

  /**
   * Warnings get the same own-line treatment as success, in yellow. A line
   * that is only an indented URL stays bare for the terminal's linkifier.
   */
  private styleWarning(text: string): string {
    return text
      .split("\n")
      .map((line) => (isUrlLine(line) ? line : this.style(line, ANSI_YELLOW)))
      .join("\n");
  }

  /**
   * The success line with the session's current MemTree page on its own
   * indented line below it (`✓ … optimized · ~813k → 408k tokens` then
   * `  <link>`), every time the line is shown. The URL stays bare for the
   * terminal's linkifier. Marks the key shown, so the end-of-turn trailer
   * does not repeat the same link.
   */
  private renderSuccess(
    prefix: PendingNoticePart,
    sessionId: string | undefined
  ): string {
    const text = resolveNoticeText(prefix);
    const link = this.currentLink(sessionId);
    if (link === undefined) return this.styleSuccess(text);
    // The session's first link may arrive with a compression: introduce it here,
    // since marking it delivered below keeps the trailer from ever doing so.
    const first = this.isFirstLink(sessionId);
    const delivered = this.deliveryFor(sessionId);
    delivered.link = link.key;
    delivered.successPage = noticePageIdentity(link.url);
    delivered.trailer = link.key;
    delivered.trailerUrl = link.url;
    const below = first ? this.firstTreeNotice(link, sessionId) : urlLine(countedLink(link));
    return `${this.styleSuccess(text)}\n${below}`;
  }

  /** No link has been shown for this session yet, and the first-tree intro is on. */
  private isFirstLink(sessionId: string | undefined): boolean {
    const delivered = this.deliveryFor(sessionId);
    return this.firstTreeIntro !== null && delivered.trailer === undefined &&
      delivered.link === undefined && delivered.trailerUrl === undefined;
  }

  /** The session's current link, shown or not. Resolver failures never break a hook. */
  private currentLink(sessionId: string | undefined): NoticePage | undefined {
    if (!this.link) return undefined;
    try {
      const input = this.link(sessionId);
      const link = input && noticePage(input);
      return link?.url && link.key ? link : undefined;
    } catch {
      return undefined;
    }
  }

  /** The link if its key changed since last shown, without marking it. Resolver failures never break a hook. */
  private resolveLink(sessionId: string | undefined): NoticePage | undefined {
    const link = this.currentLink(sessionId);
    return link && link.key !== this.deliveryFor(sessionId).link ? link : undefined;
  }

  /**
   * The trailer line for this session, or undefined when there is no link.
   * The first time a key is seen the label says so in green; afterwards the
   * label is dim. The URL stays bare either way (linkifier-safe). Rendering
   * marks the key as seen. Resolver failures never break a hook.
   */
  private renderTrailer(sessionId: string | undefined, statusLineShows?: (url: string) => boolean): string | undefined {
    if (!this.trailer) return undefined;
    let link: NoticePage | undefined;
    try {
      const input = this.trailer(sessionId);
      link = input && noticePage(input);
    } catch {
      return undefined;
    }
    if (!link?.url || !link.key) return undefined;
    const delivered = this.deliveryFor(sessionId);
    if (this.trailerPlacement === "turn" && delivered.successPage === noticePageIdentity(link.url)) return undefined;
    const isNew = link.key !== delivered.trailer && link.url !== delivered.trailerUrl;
    // "turn": one line per user turn, and only when the index changed.
    if (this.trailerPlacement === "turn" && !isNew) return undefined;
    const first = this.isFirstLink(sessionId);
    if (!first && statusLineShows?.(link.url)) return undefined;
    delivered.trailer = link.key;
    delivered.trailerUrl = link.url;
    if (first) return this.firstTreeNotice(link, sessionId);
    const label = isNew ? this.newLinkLabel() : this.styleDim(LINK_LABEL);
    return this.linkNotice(label, link);
  }

  /** A link that is news: green label, then what it is (dim). */
  private newLinkLabel(): string {
    return `${this.styleSuccess(LINK_LABEL)} · ${this.styleDim(LINK_DESCRIPTION)}`;
  }

  /**
   * The session's first tree: bold leaf title, the value in one line, the
   * URL below; for the user's first tree ever, one dim line on what to do.
   */
  private firstTreeNotice(link: NoticePage, sessionId: string | undefined): string {
    const title = this.color
      ? `${ANSI_BOLD}${this.styleSuccess(FIRST_TREE_TITLE)}${ANSI_NORMAL_INTENSITY}`
      : FIRST_TREE_TITLE;
    const notice = linkLines(title, countedLink(link), FIRST_TREE_VALUE);
    const firstEver = this.askIntro((intro) => intro.isFirstEver(sessionId)) === true;
    this.askIntro((intro) => intro.markShown(sessionId));
    return firstEver ? `${notice}\n  ${this.styleDim(FIRST_EVER_HINT)}` : notice;
  }

  /** Call the first-tree intro; a throwing one never breaks a hook. */
  private askIntro<T>(call: (intro: FirstTreeIntro) => T): T | undefined {
    try {
      return this.firstTreeIntro ? call(this.firstTreeIntro) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The link notice with its note dim. */
  private linkNotice(label: string, link: NoticePage): string {
    return linkLines(label, countedLink(link), link.note && this.styleDim(link.note));
  }

  private styleDim(text: string): string {
    return this.color ? `${ANSI_DIM}${text}${ANSI_NORMAL_INTENSITY}` : text;
  }

  private deliveryFor(sessionId: string | undefined) {
    const state = this.delivered.get(sessionId) ?? { shown: false };
    this.delivered.delete(sessionId);
    this.delivered.set(sessionId, state);
    if (this.delivered.size > 64) this.delivered.delete(this.delivered.keys().next().value);
    return state;
  }

  private style(text: string, sgr: string): string {
    return this.color ? `${sgr}${text}${ANSI_DEFAULT_FOREGROUND}` : text;
  }

  private freshPending(): PendingNotice | null {
    if (!this.pending) return null;
    if (this.now() - this.pending.createdAt > this.ttlMs) {
      this.pending = null;
      return null;
    }
    return this.pending;
  }

  private dropIfEmpty(pending: PendingNotice): void {
    if (!pending.prefix && !pending.suffix && this.pending === pending) {
      this.pending = null;
    }
  }
}

/** An indented line holding nothing but a URL (a link line in a notice). */
function isUrlLine(line: string): boolean {
  return /^\s+https?:\/\/\S+$/.test(line);
}

/** Compare the short and pinned spellings only within a turn's success/Stop pair. */
function noticePageIdentity(link: string): string {
  try {
    const url = new URL(link);
    const match = /^\/(?:m|usage\/memtree)\/([0-9a-f]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-v[13]-(?:own|served))?$/.exec(url.pathname);
    if (match) return `${url.origin}/${match[1]!.replace(/-/g, "").slice(0, 12)}`;
  } catch { /* Non-page links compare literally. */ }
  return link;
}

function resolveNoticeText(part: PendingNoticePart): string {
  try {
    return typeof part.text === "function" ? part.text() : part.text;
  } catch {
    // A late metrics formatter must never break the display hook.
    return "";
  }
}

function markDelivered(part: PendingNoticePart | undefined): void {
  if (!part?.onDelivered) return;
  try {
    part.onDelivered();
  } catch {
    // UI delivery succeeded; accounting callbacks must not break the hook.
  }
}

/** Strictly validate the subset of Claude hook input that delivery relies on. */
export function parseNoticeHookInput(value: unknown): NoticeHookInput | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  if (typeof input.session_id !== "string" || input.session_id.length === 0) {
    return null;
  }
  if (input.agent_id !== undefined && typeof input.agent_id !== "string") {
    return null;
  }
  if (input.prompt_id !== undefined && typeof input.prompt_id !== "string") {
    return null;
  }

  if (input.hook_event_name === "MessageDisplay") {
    if (
      typeof input.turn_id !== "string" ||
      typeof input.message_id !== "string" ||
      !Number.isInteger(input.index) ||
      (input.index as number) < 0 ||
      typeof input.final !== "boolean" ||
      typeof input.delta !== "string"
    ) {
      return null;
    }
    return input as unknown as MessageDisplayHookInput;
  }

  if (input.hook_event_name === "Stop" || input.hook_event_name === "StopFailure") {
    if (
      input.stop_hook_active !== undefined &&
      typeof input.stop_hook_active !== "boolean"
    ) {
      return null;
    }
    return input as unknown as StopHookInput;
  }
  if (input.hook_event_name === "SessionStart") {
    if (input.source !== undefined && typeof input.source !== "string") return null;
    if (input.transcript_path !== undefined && typeof input.transcript_path !== "string") {
      return null;
    }
    return input as unknown as SessionStartHookInput;
  }
  if (input.hook_event_name === "UserPromptSubmit") {
    if (typeof input.prompt !== "string") return null;
    return input as unknown as UserPromptSubmitHookInput;
  }
  if (input.hook_event_name === "PreCompact") {
    if (typeof input.trigger !== "string") return null;
    return input as unknown as PreCompactHookInput;
  }
  if (
    input.hook_event_name === "SubagentStart" ||
    input.hook_event_name === "SubagentStop"
  ) {
    if (typeof input.agent_id !== "string" || input.agent_id.length === 0) {
      return null;
    }
    if (input.agent_type !== undefined && typeof input.agent_type !== "string") {
      return null;
    }
    return input as unknown as SubagentLifecycleHookInput;
  }
  return null;
}

export interface SessionNoticePlugin {
  dir: string;
  close(): void;
}

/** Prepend the repeatable global option without disturbing any user argv. */
export function withSessionNoticePluginArgs(
  args: readonly string[],
  pluginDir: string
): string[] {
  return ["--plugin-dir", pluginDir, ...args];
}

/**
 * Build a minimal session-only plugin. --plugin-dir is repeatable, unlike
 * --settings (where Claude keeps only the final occurrence), so this composes
 * with all user settings and hooks.
 */
export function createSessionNoticePlugin(
  hookUrl: string,
  opts: {
    messageDisplay?: boolean;
    tempRoot?: string;
    /** Session banner, rendered by Claude Code under a "SessionStart:… says:" label. */
    startupMessage?: string;
    /**
     * Forward SessionStart(resume) to the proxy so a resumed session shows
     * its MemTree link. SessionStart accepts no `http` hooks, so a tiny Node
     * script (run with this process's own Node) relays stdin to `hookUrl`.
     */
    resumeLink?: boolean;
    /**
     * A resume's current MemTree guidance (resume-guidance.ts), from a
     * SessionStart hook of its own: the same relay, to the guidance path.
     */
    resumeGuidance?: boolean;
    /**
     * Ask the proxy before a typed /compact (PreCompact, manual only), which
     * answers it with a note while MemTree compresses (model-context.ts).
     * Default on; off under CCC_AUTO_COMPACT=1, where Claude Code's own wins.
     */
    interceptCompact?: boolean;
    /** Point the parent at a finished subagent's tree (PostToolUse on Agent|Task). */
    subagentResult?: boolean;
  } = {}
): SessionNoticePlugin {
  const url = new URL(hookUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("notice hook URL must use randomized localhost HTTP endpoint");
  }

  const dir = fs.mkdtempSync(
    path.join(opts.tempRoot ?? os.tmpdir(), "ccc-notice-plugin-")
  );
  const manifestDir = path.join(dir, ".claude-plugin");
  const hooksDir = path.join(dir, "hooks");
  const commandsDir = path.join(dir, "commands");
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  // Listed in the slash-command menu; the proxy answers it from the
  // UserPromptSubmit hook (see MEMTREE_VIEW_COMMAND) before any model turn.
  // The body only runs if that hook could not answer (proxy gone).
  fs.mkdirSync(commandsDir, { recursive: true });
  for (const [name, source] of Object.entries(SESSION_COMMANDS)) {
    fs.writeFileSync(path.join(commandsDir, `${name}.md`), source, { mode: 0o600 });
  }

  const hook = { type: "http", url: hookUrl, timeout: 5 };
  // Claude Code shows a PreCompact hook's URL to the user and records it in the
  // transcript, so it gets a path without the token (it takes PreCompact only).
  const compactHook = { type: "http", url: `${url.origin}${PRECOMPACT_HOOK_PATH}`, timeout: 5 };
  const hooks: Record<string, unknown> = {
    Stop: [{ hooks: [hook] }],
    StopFailure: [{ hooks: [hook] }],
    UserPromptSubmit: [{ hooks: [hook] }],
    SubagentStart: [{ hooks: [hook] }],
    SubagentStop: [{ hooks: [hook] }],
  };
  if (opts.messageDisplay !== false) {
    hooks.MessageDisplay = [{ hooks: [hook] }];
  }
  if (opts.subagentResult) hooks.PostToolUse = [subagentResultHook(hookUrl)];
  if (opts.interceptCompact !== false) {
    hooks.PreCompact = [{ matcher: "manual", hooks: [compactHook] }];
  }
  if (opts.startupMessage) {
    hooks.SessionStart = [
      ...((hooks.SessionStart as unknown[] | undefined) ?? []),
      startupBannerHook(hooksDir, opts.startupMessage),
    ];
  }

  const relay = path.join(hooksDir, RESUME_RELAY_FILE);
  if (opts.resumeLink || opts.resumeGuidance) {
    fs.writeFileSync(relay, RESUME_RELAY_SOURCE, { mode: 0o600 });
  }
  if (opts.resumeLink) {
    hooks.SessionStart = [
      ...((hooks.SessionStart as unknown[] | undefined) ?? []),
      {
        // Every session start that could already have a page. A fresh or
        // cleared session has none yet, so in practice this answers resumes;
        // a compaction needs no line, but it tells the proxy that the
        // transcript lost its MemTree notices (model-context.ts).
        matcher: "startup|resume|clear|compact|fork",
        hooks: [
          {
            type: "command",
            command: [process.execPath, relay, hookUrl]
              .map(singleQuoteForShell)
              .join(" "),
            timeout: 5,
          },
        ],
      },
    ];
  }
  if (opts.resumeGuidance) {
    hooks.SessionStart = [
      ...((hooks.SessionStart as unknown[] | undefined) ?? []),
      {
        // Only a resumed history can hold older MemTree instructions.
        matcher: "resume|fork",
        hooks: [
          {
            type: "command",
            command: [process.execPath, relay, `${hookUrl}${RESUME_GUIDANCE_HOOK_SUFFIX}`]
              .map(singleQuoteForShell)
              .join(" "),
            timeout: 5,
          },
        ],
      },
    ];
  }

  writePluginFiles(dir, hooks);

  let closed = false;
  return {
    dir,
    close() {
      if (closed) return;
      closed = true;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A plugin with only the SessionStart banner, for a session that runs without the
 * proxy (MemTree paused: plain Claude Code, see paused-session.ts). No http hooks,
 * commands or relays: nothing in it needs ccc's local server.
 */
export function createStartupBannerPlugin(
  startupMessage: string,
  opts: { tempRoot?: string } = {}
): SessionNoticePlugin {
  const dir = fs.mkdtempSync(path.join(opts.tempRoot ?? os.tmpdir(), "ccc-notice-plugin-"));
  const hooksDir = path.join(dir, "hooks");
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  const hooks = { SessionStart: [startupBannerHook(hooksDir, startupMessage)] };
  writePluginFiles(dir, hooks);
  let closed = false;
  return {
    dir,
    close() {
      if (closed) return;
      closed = true;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A plugin with only the subagent hooks, for print (`-p`) / non-TTY sessions,
 * which get none of the display hooks: SubagentStart, which the proxy answers
 * with the parent's memory hint (subagent-hint.ts), and SubagentStop, which
 * retires what SubagentStart recorded. Neither writes to stdout, so `-p` output
 * changes only by this plugin's entry in a stream-json `init` event.
 */
export function createSubagentHookPlugin(
  hookUrl: string,
  opts: {
    tempRoot?: string;
    /**
     * Name earlier sessions in this project with the first prompt (project-trees.ts):
     * a UserPromptSubmit hook to PROJECT_TREES_HOOK_SUFFIX, answered with
     * additionalContext only. Not SessionStart: Claude Code always prints SessionStart
     * hook events (with the hook's output) on stream-json stdout; UserPromptSubmit's
     * only with --include-hook-events.
     */
    projectTrees?: boolean;
    /** Point the parent at a finished subagent's tree (PostToolUse on Agent|Task). */
    subagentResult?: boolean;
  } = {}
): SessionNoticePlugin {
  const url = new URL(hookUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    throw new Error("notice hook URL must use randomized localhost HTTP endpoint");
  }
  const dir = fs.mkdtempSync(path.join(opts.tempRoot ?? os.tmpdir(), "ccc-notice-plugin-"));
  const hooksDir = path.join(dir, "hooks");
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  const hook = { type: "http", url: hookUrl, timeout: 5 };
  const hooks: Record<string, unknown> = {
    SubagentStart: [{ hooks: [hook] }],
    SubagentStop: [{ hooks: [hook] }],
  };
  if (opts.subagentResult) hooks.PostToolUse = [subagentResultHook(hookUrl)];
  if (opts.projectTrees) {
    hooks.UserPromptSubmit = [{
      hooks: [{ type: "http", url: `${hookUrl}${PROJECT_TREES_HOOK_SUFFIX}`, timeout: 5 }],
    }];
  }
  writePluginFiles(dir, hooks);
  let closed = false;
  return {
    dir,
    close() {
      if (closed) return;
      closed = true;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * SessionStart accepts only `command`/`mcp_tool` hooks, never `http`, so the
 * banner is baked into a static file the shell reads verbatim. It must NOT be
 * `echo`'d: sh and zsh expand backslash escapes, turning the JSON's \n into a
 * raw newline and silently corrupting the payload.
 */
function startupBannerHook(hooksDir: string, message: string): unknown {
  fs.writeFileSync(
    path.join(hooksDir, STARTUP_NOTICE_FILE),
    JSON.stringify({ systemMessage: message }) + "\n",
    { mode: 0o600 }
  );
  return {
    // A compaction continues the same conversation; only real session
    // starts (fresh, --resume, /clear) re-show the banner.
    matcher: "startup|resume|clear",
    hooks: [
      {
        type: "command",
        command: `IFS= read -r banner < ${singleQuoteForShell(path.join(hooksDir, STARTUP_NOTICE_FILE))} && printf '%s' "$banner"`,
        timeout: 5,
      },
    ],
  };
}

/** The manifest and hooks.json every ccc session plugin has. */
function writePluginFiles(dir: string, hooks: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({
      // Claude Code lists plugin commands as `/<name>:<command>`, so this
      // short name is what users see: `/ccc:memtree`, `/ccc:memtree-view`, …
      name: SESSION_PLUGIN_NAME,
      version: "1.0.0",
      description: "Session-only display hooks for Claude Code Infinite",
    }),
    { mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(dir, "hooks", "hooks.json"),
    JSON.stringify({ description: "Display MemTree state", hooks }),
    { mode: 0o600 }
  );
}

/**
 * POSIX single-quoting: everything inside is literal, and an embedded quote is
 * spliced in as '\''. The mkdtemp path is ours, but quoting keeps a hostile
 * TMPDIR from turning the hook command into arbitrary shell.
 */
function singleQuoteForShell(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Return true only for known Claude versions that support MessageDisplay. */
export function supportsMessageDisplay(versionOutput: string): boolean {
  const match = versionOutput.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  if (!match) return false;
  const current = match.slice(1, 4).map(Number);
  const minimum = MESSAGE_DISPLAY_MIN_VERSION.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (current[i] !== minimum[i]) return current[i] > minimum[i];
  }
  return true;
}

/**
 * Claude Code 2.1.353 fires StopFailure but discards its output. It refreshes
 * the status line after the error, so also put the advice there. Use only
 * session files, never promote project commands to trusted --settings, and
 * leave an explicit --settings alone (Claude uses only the last one).
 */
export function creditStatusLine(dir: string, settings: string, platform = process.platform): {
  file: string; show: (line: string) => void; clear: () => boolean;
} | undefined {
  if (platform === "win32") return undefined;
  try {
    for (const name of ["settings.json", "settings.local.json"]) {
      const project = path.join(process.cwd(), ".claude", name);
      if (fs.existsSync(project) && JSON.parse(fs.readFileSync(project, "utf8")).statusLine) {
        return undefined;
      }
    }
    const current = fs.existsSync(settings)
      ? JSON.parse(fs.readFileSync(settings, "utf8")).statusLine : undefined;
    if (current !== undefined && (current?.type !== "command" || typeof current.command !== "string")) {
      return undefined;
    }
    const advice = path.join(dir, "credit-advice");
    const file = path.join(dir, "credit-settings.json");
    const rendered = path.join(dir, "credit-rendered");
    const quoted = singleQuoteForShell(advice);
    // A managed setting can override this command. Mark delivery only when it runs.
    // Pass stdin to the user's command, or drain it so the writer never gets EPIPE.
    const command = `if [ -s ${quoted} ]; then cat ${quoted} && : > ${singleQuoteForShell(rendered)}; fi\n` +
      (current?.command || "cat >/dev/null");
    const statusLine = { ...current, type: "command", command };
    fs.writeFileSync(file, JSON.stringify({ statusLine }), { mode: 0o600 });
    return {
      file,
      show(line) {
        try { fs.writeFileSync(advice, line + "\n", { mode: 0o600 }); }
        catch { /* Fall back to the next prompt and exit. */ }
      },
      clear() {
        try { fs.rmSync(advice, { force: true }); } catch { /* Session cleanup retries. */ }
        return fs.existsSync(rendered);
      },
    };
  } catch { return undefined; }
}
