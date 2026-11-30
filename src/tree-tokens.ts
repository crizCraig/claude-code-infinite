/** Estimated source tokens for the linked tree, as measured by its root node. */
export function sourceTokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function tokenLabel(value: unknown): string | undefined {
  const tokens = sourceTokens(value);
  if (tokens === undefined) return undefined;
  const compact = new Intl.NumberFormat("en-US", {
    notation: "compact", maximumFractionDigits: tokens >= 1_000_000 ? 1 : 0,
  }).format(tokens).replace("K", "k");
  return `${compact} ${tokens === 1 ? "token" : "tokens"}`;
}

/** The URL stays separate so hyperlink targets and the plain URL printed by ccc link stay usable. */
export function countedLink(url: string, tokens?: number): string {
  const label = tokenLabel(tokens);
  return label === undefined ? url : `${label} · ${url}`;
}
