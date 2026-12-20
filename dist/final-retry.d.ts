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
    digest: string;
    count: number;
    limit: number;
    created: number;
    due: number;
    attempts: number;
}
type Send = (messages: Message[], receipt: Receipt) => Promise<IndexAnswer | null>;
export declare function accepted(answer: IndexAnswer | null): boolean;
export declare class FinalRetries {
    private readonly account;
    private readonly projects;
    private readonly backend;
    private readonly queue;
    private readonly active;
    private readonly delivered;
    constructor(options: RetryOptions, url: string, account: string);
    submit(session: string, agent: string | undefined, messages: Message[], limit: number, send: () => Promise<IndexAnswer | null>): Promise<boolean>;
    /** One due upload per activity, with no persistent timer or shutdown extension. */
    retry(signal: AbortSignal, normalize: (messages: Message[]) => Message[], send: Send): Promise<void>;
    private attempt;
    private delay;
    private expired;
    private transcript;
    private key;
    private read;
    private write;
}
export {};
//# sourceMappingURL=final-retry.d.ts.map