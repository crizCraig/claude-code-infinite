export declare const STATUS_LINK_DIR = "statusline";
export declare const STATUS_LINK_SUFFIX = ".url";
export declare function statusLinkDir(): string;
export interface StatusLink {
    url: string;
    sourceTokens?: number;
}
/** Only the renderer consumes the display record. The bare URL is authoritative. */
export declare function readStatusPage(sessionId: unknown, dir?: string, runId?: string): StatusLink | undefined;
/** The cached link for `sessionId`, or undefined. Never throws. */
export declare function readStatusLink(sessionId: unknown, dir?: string): string | undefined;
export declare function recordStatuslineRender(sessionId: unknown, url: string | undefined, dir?: string): void;
export declare function recentlyRenderedLink(sessionId: string, since: number, dir: string): string | undefined;
export declare class StatusLinkFiles {
    readonly dir: string;
    private readonly maxFiles;
    readonly runId: `${string}-${string}-${string}-${string}-${string}`;
    private readonly written;
    private writes;
    constructor(dir?: string, maxFiles?: number);
    /** Record `url` as the session's link; writes only when it changed. Never throws. */
    write(sessionId: string | undefined, url: string | undefined, sourceTokens?: number, publishRecord?: boolean): void;
    /** The last link published by this launch, for its interactive exit hint. */
    published(sessionId: string | undefined): StatusLink | undefined;
    /** Withdraw the count without repairing, replacing or pruning the URL. */
    clearCount(sessionId: string): void;
    private writeRecord;
    /** Remove the session's link (a stale one with nothing to replace it). Never throws. */
    remove(sessionId: string): void;
    private remember;
    /** Keep the newest maxFiles links (by modification time). */
    private prune;
}
//# sourceMappingURL=status-link.d.ts.map