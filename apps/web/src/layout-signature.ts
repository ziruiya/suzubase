// Producer-independent signature for form layouts.
//
// A layout that round-trips through the API comes back from Postgres jsonb
// with object keys in storage order, not insertion order, so a plain
// JSON.stringify comparison between a locally built layout and its
// server-returned echo never matches. The designer canvas compares layout
// signatures to tell its own autosave echoes apart from genuine external
// changes; those comparisons must therefore be key-order independent while
// remaining sensitive to array order (row/cell order is business meaning).
export function stableSignature(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableSignature).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ':' + stableSignature((value as Record<string, unknown>)[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
