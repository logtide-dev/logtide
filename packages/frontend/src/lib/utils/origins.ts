/** The allowed origins box: one per line or comma separated, null for no restriction. */
export function parseOrigins(raw: string): string[] | null {
  const list = raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}
