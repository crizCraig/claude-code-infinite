export interface TreeLink {
    readonly url: string;
    readonly size?: number;
}
/** Keep only the URL and the size supplied for that page. */
export declare function treeLink({ url, size }: {
    url: string;
    size?: unknown;
}): TreeLink;
export declare function tokenLabel(value: unknown): string | undefined;
/** The URL stays separate so hyperlink targets and the plain URL printed by ccc link stay usable. */
export declare function countedLink(link: TreeLink, formatUrl?: (url: string) => string): string;
//# sourceMappingURL=tree-tokens.d.ts.map