/**
 * Reading the answer of an outside server. Its size is not ours to choose, and
 * fetch inflates it on the way, so what is counted is the inflated bytes: chunk
 * by chunk, up to a limit, then the rest is cancelled.
 */

export class AnswerTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`The answer is larger than ${maxBytes} bytes`);
    this.name = 'AnswerTooLargeError';
  }
}

export interface CappedAnswer {
  /** At most `maxBytes` of the body. */
  data: Buffer;
  truncated: boolean;
}

export async function readCapped(response: Response, maxBytes: number): Promise<CappedAnswer> {
  const reader = response.body?.getReader();
  if (!reader) return { data: Buffer.alloc(0), truncated: false };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { data: Buffer.concat(chunks), truncated: false };
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      // Not awaited for its result: a body that fails to cancel is already gone.
      await reader.cancel().catch(() => {});
      return { data: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(value);
    size += value.byteLength;
  }
}

/** The whole body, for an answer that is of no use in part. */
export async function readWhole(response: Response, maxBytes: number): Promise<Buffer> {
  const { data, truncated } = await readCapped(response, maxBytes);
  if (truncated) throw new AnswerTooLargeError(maxBytes);
  return data;
}

/**
 * Looks for a text in the body as it arrives, keeping none of it but the few
 * characters a match could span two chunks with, over at most `maxBytes`.
 */
export async function findInBody(
  response: Response,
  text: string,
  maxBytes: number
): Promise<{ found: boolean; truncated: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { found: text === '', truncated: false };
  const decoder = new TextDecoder();
  let tail = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    const truncated = !done && size + value.byteLength > maxBytes;
    const chunk = done
      ? decoder.decode()
      : decoder.decode(truncated ? value.subarray(0, maxBytes - size) : value, { stream: true });
    const seen = tail + chunk;
    const found = seen.includes(text);
    if (found || truncated) {
      await reader.cancel().catch(() => {});
      return { found, truncated: !found };
    }
    if (done) return { found: false, truncated: false };
    size += value.byteLength;
    tail = text.length > 1 ? seen.slice(1 - text.length) : '';
  }
}

/** Lets go of a body nobody is going to read. */
export function discardBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/**
 * The same answer with its body already read and bounded, for a library that
 * reads bodies on its own.
 */
export async function bufferedResponse(response: Response, maxBytes: number): Promise<Response> {
  const data = await readWhole(response, maxBytes);
  const headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response([101, 204, 205, 304].includes(response.status) ? null : new Uint8Array(data), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
