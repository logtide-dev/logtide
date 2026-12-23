// An agent can call a tool in a loop: each credential gets one pattern search
// at a time and a few a minute, on top of the slots every search shares.

const PER_MINUTE = 6;
const MINUTE_MS = 60_000;

const busy = new Set<string>();
const calls = new Map<string, number[]>();

/** The release of a turn, or null when the credential has to wait. */
export function takePatternTurn(credentialId: string): (() => void) | null {
  const now = Date.now();
  const recent = (calls.get(credentialId) ?? []).filter((at) => now - at < MINUTE_MS);
  if (busy.has(credentialId) || recent.length >= PER_MINUTE) return null;
  calls.set(credentialId, [...recent, now]);
  busy.add(credentialId);
  return () => {
    busy.delete(credentialId);
  };
}
