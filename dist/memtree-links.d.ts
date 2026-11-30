export interface StoredMemtreeLink {
    url: string;
    index: string;
    sourceTokens?: number;
    compressed: boolean;
    updatedAt: string;
}
export declare const MEMTREE_LINKS_MAX_SESSIONS = 200;
export declare class MemtreeLinkStore {
    readonly filePath: string;
    private readonly maxSessions;
    private entries;
    constructor(filePath: string, maxSessions?: number);
    /** Pick up pages another process wrote before an in-app resume. */
    reload(): void;
    get(sessionId: string): StoredMemtreeLink | undefined;
    /** Whether any session other than `sessionId` has a stored page. */
    hasOtherSession(sessionId: string | undefined): boolean;
    put(sessionId: string, link: Omit<StoredMemtreeLink, "updatedAt">): void;
    private readAll;
}
//# sourceMappingURL=memtree-links.d.ts.map