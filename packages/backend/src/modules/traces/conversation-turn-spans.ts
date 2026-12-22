import { conversationIdOf } from '@logtide/reservoir';

export interface TraceSpanLink {
  span_id: string;
  parent_span_id: string | null;
  attributes: Record<string, unknown> | null | undefined;
  events: unknown;
}

/** A tool call id shorter than this is not looked for in messages: `1` is in any of them. */
const CALL_ID_MIN_LENGTH = 6;

/**
 * The spans of one trace that belong to conversation `id`. While the trace
 * holds one conversation that is every span. A trace can hold several (one
 * process, one parent span), and then a span belongs to the conversation that
 * is, in this order: its own id; that of the nearest span above it with one;
 * the only one whose calls mention its tool call id; the only one under the
 * nearest span above it that has any. A span that could be of more than one
 * belongs to none: better a tool missing than one of somebody else's chat.
 */
export function spansOfConversation<T extends TraceSpanLink>(id: string, spans: T[]): { spans: T[]; shared: boolean } {
  const own = new Map(spans.map((s) => [s.span_id, conversationIdOf(s.attributes)]));
  const all = new Set([...own.values()].filter((v): v is string => v !== null));
  if (all.size <= 1) return { spans, shared: false };

  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const above = (span: T): T[] => {
    const out: T[] = [];
    const seen = new Set([span.span_id]);
    for (let at = span.parent_span_id; at && !seen.has(at); at = byId.get(at)?.parent_span_id ?? null) {
      seen.add(at);
      const parent = byId.get(at);
      if (parent) out.push(parent);
    }
    return out;
  };

  // The conversations found under each span.
  const under = new Map<string, Set<string>>();
  for (const span of spans) {
    const conversation = own.get(span.span_id);
    if (!conversation) continue;
    for (const parent of above(span)) {
      let found = under.get(parent.span_id);
      if (!found) under.set(parent.span_id, (found = new Set()));
      found.add(conversation);
    }
  }

  const messages = spans.flatMap((s) => {
    const conversation = own.get(s.span_id);
    return conversation ? [{ conversation, text: JSON.stringify([s.attributes, s.events]) }] : [];
  });
  const byCallId = (span: T): Set<string> => {
    const callId = span.attributes?.['gen_ai.tool.call.id'];
    if (typeof callId !== 'string' || callId.length < CALL_ID_MIN_LENGTH) return new Set();
    return new Set(messages.filter((m) => m.text.includes(callId)).map((m) => m.conversation));
  };

  const ownerOf = (span: T): string | null => {
    const mine = own.get(span.span_id);
    if (mine) return mine;
    const parents = above(span);
    const inherited = parents.map((p) => own.get(p.span_id)).find((v) => v);
    if (inherited) return inherited;
    let candidates = byCallId(span);
    if (candidates.size === 0) {
      const near = [span, ...parents].find((s) => under.has(s.span_id));
      if (near) candidates = under.get(near.span_id)!;
    }
    return candidates.size === 1 ? [...candidates][0] : null;
  };

  return { spans: spans.filter((s) => ownerOf(s) === id), shared: true };
}
