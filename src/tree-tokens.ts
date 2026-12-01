export interface TreeLink {
  readonly url: string;
  readonly size?: number;
}

/** Keep only the URL and the size supplied for that page. */
export function treeLink({ url, size }: { url: string; size?: unknown }): TreeLink {
  const tokens = sourceTokens(size);
  return tokens === undefined ? { url } : { url, size: tokens };
}

/** Estimated source tokens for the linked tree, as measured by its root node. */
function sourceTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function tokenLabel(value: unknown): string | undefined {
  const tokens = sourceTokens(value);
  if (tokens === undefined) return undefined;
  // Arithmetic avoids starting ICU on each status-line render.
  if (tokens < 1_000) return String(tokens);
  const thousands = Math.round(tokens / 1_000);
  if (thousands < 1_000) return `${thousands}k`;
  const millions = Math.round(tokens / 100_000) / 10;
  if (millions < 1_000) return `${millions}M`;
  const billions = Math.round(tokens / 100_000_000) / 10;
  if (billions < 1_000) return `${billions}B`;
  return `${Math.round(tokens / 100_000_000_000) / 10}T`;
}

/** The URL stays separate so hyperlink targets and the plain URL printed by ccc link stay usable. */
export function countedLink(link: TreeLink, formatUrl?: (url: string) => string): string {
  const url = formatUrl ? formatUrl(link.url) : link.url;
  const label = tokenLabel(link.size);
  return label === undefined ? url : `${label} · ${url}`;
}
