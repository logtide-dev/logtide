import type { SpanNode as SharedSpanNode } from '@logtide/shared';
import type { SpanRecord } from '$lib/api/traces';

export { buildSpanTree } from '@logtide/shared';

export type SpanNode = SharedSpanNode<SpanRecord>;


// Service colours come from the dedicated categorical palette (`--trace-1` to `--trace-8`, see app.css):
// eight distinct hues, none red because red means error.
const SERVICE_COLOR_TOKENS = Array.from({ length: 8 }, (_, i) => `--trace-${i + 1}`);

function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Token name (for example `--trace-1`) for a service: its position in the trace's (sorted) service list
 * picks a token, wrapping after eight. A service missing from the list falls back to a stable hash.
 * Stable within one trace as long as `services` is.
 */
export function serviceColorToken(service: string, services: string[]): string {
  const index = services.indexOf(service);
  const slot = index >= 0 ? index : hashText(service);
  return SERVICE_COLOR_TOKENS[slot % SERVICE_COLOR_TOKENS.length];
}

/** CSS colour for a service, see `serviceColorToken`. */
export function serviceColorVar(service: string, services: string[]): string {
  return `hsl(var(${serviceColorToken(service, services)}))`;
}
