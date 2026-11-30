export interface StoredMemtreeLink {
    url: string;
    index: string;
    sourceTokens?: number;
    fingerprint?: string;
    compressed: boolean;
    updatedAt: string;
}
export declare const MEMTREE_LINKS_MAX_SESSIONS = 200;
export declare class MemtreeLinkStore {
    readonly filePath: string;
    private readonly maxSessions;
    private entries;
    constructor(filePath?: string, maxSessions?: number);
    /** Pick up pages another process wrote before an in-app resume. */
    reload(): void;
    get(sessionId: string, fingerprint?: string): StoredMemtreeLink | undefined;
    /** Whether any session other than `sessionId` has a stored page. */
    hasOtherSession(sessionId: string | undefined): boolean;
    remove(sessionId: string): void;
    clearCount(sessionId: string, fingerprint?: string): void;
    put(sessionId: string, link: Omit<StoredMemtreeLink, "updatedAt" | "fingerprint">, fingerprint?: string): void;
    private save;
    private readAll;
}
//# sourceMappingURL=memtree-links.d.ts.map