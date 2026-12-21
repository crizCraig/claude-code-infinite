import { type Referenced } from "./image-refs.js";
import { type Message } from "./turns.js";
export interface RetryOptions {
    queue: string;
    projects?: string;
}
export interface IndexAnswer {
    index_accepted?: boolean;
    index_reason?: string;
    index_retry_after_seconds?: number;
}
interface Receipt {
    session: string;
    agent?: string;
    backend: string;
    account: string;
    snapshot: string;
    root: string;
    id: string;
    source: string;
    digest: string;
    refMask: string;
    dropped: number;
    stopped?: "terminal" | "exhausted";
    count: number;
    limit: number;
    created: number;
    due: number;
    attempts: number;
}
export type CheckUpload = (payload: string, refs: string[], dropped: number) => Promise<boolean>;
type Send = (messages: Message[], receipt: Receipt, check: CheckUpload, plan: Referenced<Message[]>) => Promise<IndexAnswer | null>;
export declare function accepted(answer: IndexAnswer | null): boolean;
export declare class FinalRetries {
    private readonly account;
    private readonly projects;
    private readonly backend;
    private readonly queue;
    private readonly root;
    private readonly delivered;
    constructor(options: RetryOptions, url: string, account: string);
    supersede(session: string, messages: Message[]): void;
    submit(session: string, agent: string | undefined, messages: Message[], limit: number, send: (check?: CheckUpload) => Promise<IndexAnswer | null>): Promise<boolean>;
    /** One due upload per activity. Reads here are hints only. Recheck under
     * the file lock after async reconstruction, immediately before fetch. */
    retry(signal: AbortSignal, normalize: (messages: Message[]) => Message[], send: Send): Promise<void>;
    private attempt;
    private locked;
    private expired;
    private transcript;
    private key;
    private read;
    private write;
}
export {};
//# sourceMappingURL=final-retry.d.ts.map