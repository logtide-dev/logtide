/**
 * What LogTide's own frontend tells about itself holds addresses as origin and
 * path: no query string, no fragment, and no invitation token in a path. It is
 * applied where logs and spans leave, so it covers messages, breadcrumbs, span
 * attributes, error reports and the referrer alike.
 */

/** A run of text an address can be in. */
const WORD = /[^\s"'<>]+/g;
/** Parameters that carry a credential, also in text that holds no whole address. */
const CREDENTIAL = /([?&#](?:[a-z_]*token|ticket|code|state)=)[^&\s"'<>)]+/gi;
/** The pages and the API route whose path holds an invitation token. */
const INVITATION = /(\/invite\/|\/invitations\/token\/)[^/\s"'<>()?#[\]]+/g;

/**
 * A word without the query string or fragment of the address or path in it;
 * closing brackets after it stay. One pass, whatever the word holds.
 */
function withoutQuery(word: string): string {
  const query = word.indexOf('?');
  const fragment = word.indexOf('#');
  const at = query === -1 ? fragment : fragment === -1 ? query : Math.min(query, fragment);
  if (at === -1 || word.lastIndexOf('/', at) === -1) return word;
  let end = word.length;
  while (end > at && word[end - 1] === ')') end--;
  return word.slice(0, at) + word.slice(end);
}

export function scrubText(text: string): string {
  return text.replace(INVITATION, '$1[redacted]').replace(WORD, withoutQuery).replace(CREDENTIAL, '$1[redacted]');
}

/** Attributes that are a query string by themselves. */
const DROPPED_KEYS = new Set(['http.query_string']);

function scrub(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 30) return '[truncated]';
  const json = (value as { toJSON?: () => unknown }).toJSON;
  if (typeof json === 'function') return scrub(json.call(value), depth + 1);
  if (Array.isArray(value)) return value.map((item) => scrub(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !DROPPED_KEYS.has(key))
      .map(([key, item]) => [key, scrub(item, depth + 1)]),
  );
}

interface Transport {
  sendLogs(logs: any[]): Promise<void>;
  sendSpans?(spans: any[]): Promise<void>;
  flush(): Promise<void>;
  destroy?(): void;
}

/**
 * Puts the scrubbing in front of the transport of an SDK client. The SDK has no
 * public hook for it that the browser setup keeps.
 */
export function scrubClient(client: object | null): void {
  if (!client) return;
  const holder = client as unknown as { transport: Transport };
  const inner = holder.transport;
  holder.transport = {
    sendLogs: (logs) => inner.sendLogs(scrub(logs, 0) as any[]),
    sendSpans: async (spans) => inner.sendSpans?.(scrub(spans, 0) as any[]),
    flush: () => inner.flush(),
    destroy: () => inner.destroy?.(),
  };
}
