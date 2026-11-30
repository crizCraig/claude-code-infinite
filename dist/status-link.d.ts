export declare const STATUS_LINK_DIR = "statusline";
export declare const STATUS_LINK_SUFFIX = ".url";
export declare function statusLinkDir(): string;
export interface StatusLink {
    url: string;
    sourceTokens?: number;
}
/** The atomic display record. Older proxies wrote only the public .url file. */
export declare function readStatusPage(sessionId: unknown, dir?: string, fingerprint?: string): StatusLink | undefined;
/** The cached link for `sessionId`, or undefined. Never throws. */
export declare function readStatusLink(sessionId: unknown, dir?: string): string | undefined;
export declare function recordStatuslineRender(sessionId: unknown, url: string | undefined, dir?: string): void;
export declare function recentlyRenderedLink(sessionId: string, since: number, dir: string): string | undefined;
export declare class StatusLinkFiles {
    readonly dir: string;
    private readonly maxFiles;
    private writes;
    constructor(dir?: string, maxFiles?: number);
    /** Record `url` as the session's link; writes only when it changed. Never throws. */
    write(sessionId: string | undefined, url: string | undefined, tokens?: number, fingerprint?: string): void;
    /** One local existence check on an active request. Read or write records only after pruning. */
    missing(sessionId: string): Promise<boolean>;
    /** Remove the session's link (a stale one with nothing to replace it). Never throws. */
    remove(sessionId: string): void;
    /** Keep the newest maxFiles links (by modification time). */
    private prune;
}
//# sourceMappingURL=status-link.d.ts.map