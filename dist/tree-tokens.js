/** Estimated source tokens for the linked tree, as measured by its root node. */
export function sourceTokens(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export function tokenLabel(value) {
    const tokens = sourceTokens(value);
    if (tokens === undefined)
        return undefined;
    // Just the number (Craig, 2026-11-30): "9.2M", not "9.2M tokens".
    return compactCount(tokens);
}
// The status-line CLI starts fresh every render. Arithmetic avoids cold-starting ICU.
function compactCount(tokens) {
    if (tokens < 1_000)
        return String(tokens);
    const thousands = Math.round(tokens / 1_000);
    if (thousands < 1_000)
        return `${thousands}k`;
    const millions = Math.round(tokens / 100_000) / 10;
    if (millions < 1_000)
        return `${millions}M`;
    const billions = Math.round(tokens / 100_000_000) / 10;
    if (billions < 1_000)
        return `${billions}B`;
    return `${Math.round(tokens / 100_000_000_000) / 10}T`;
}
/** The URL stays separate so hyperlink targets and the plain URL printed by ccc link stay usable. */
export function countedLink(url, tokens) {
    const label = tokenLabel(tokens);
    return label === undefined ? url : `${label} · ${url}`;
}
//# sourceMappingURL=tree-tokens.js.map