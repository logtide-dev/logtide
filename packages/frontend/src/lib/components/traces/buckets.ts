/** Guards the axis against a range and width that would produce an absurd column count. */
const MAX_COLUMNS = 20_000;

/** Epoch multiples of the bucket width, from the bucket holding `from` to the one holding `to`. */
export function bucketStarts(from: Date, to: Date, bucketSeconds: number): number[] {
  const width = bucketSeconds * 1000;
  const a = from.getTime();
  const b = to.getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(width > 0) || b < a) return [];
  const first = Math.floor(a / width) * width;
  const last = Math.floor(b / width) * width;
  const out: number[] = [];
  for (let t = first; t <= last && out.length < MAX_COLUMNS; t += width) out.push(t);
  return out;
}
