import { type TreeLink } from "./tree-tokens.js";
export declare const STATUS_LINK_DIR = "statusline";
export declare const STATUS_LINK_SUFFIX = ".url";
export declare function statusLinkDir(): string;
/** A legacy .url or a mismatched record still renders the published URL. */
export declare function readStatusPage(sessionId: unknown, dir?: string): TreeLink | undefined;
/** The cached link for `sessionId`, or undefined. Never throws. */
export declare function readStatusLink(sessionId: unknown, dir?: string): string | undefined;
export declare function recordStatuslineRender(sessionId: unknown, url: string | undefined, dir?: string): void;
export declare function recentlyRenderedLink(sessionId: string, since: number, dir: string): string | undefined;
export declare class StatusLinkFiles {
    readonly dir: string;
    private readonly maxFiles;
    private readonly written;
    private writes;
    constructor(dir?: string, maxFiles?: number);
    /** Keep the legacy URL's write and prune schedule, and publish its whole display record. */
    write(sessionId: string | undefined, page: TreeLink): void;
    /** Remove the session's link (a stale one with nothing to replace it). Never throws. */
    remove(sessionId: string): void;
    private remember;
    /** Keep the newest maxFiles links (by modification time). */
    private prune;
}
//# sourceMappingURL=status-link.d.ts.map