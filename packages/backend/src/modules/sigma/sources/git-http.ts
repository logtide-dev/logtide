/**
 * The only code that reaches a git server. The Authorization header is added
 * here, for the origin of the repository alone: the git library never sees the
 * token. Addresses are checked by safeFetch, redirects are refused.
 */

import { safeFetch, SsrfBlockedError } from '../../../utils/ssrf-guard.js';
import { SourceError, type SourceErrorCode } from './errors.js';
import type { SourceLimits } from './limits.js';
import { memoryToDownload } from './memory.js';
import { filterPackets } from './packets.js';

export interface SourceCredentials {
  username: string;
  token: string;
}

export type SendRequest = (url: string, init: RequestInit) => Promise<Response>;

export interface GitHttpOptions {
  /** Address of the repository. */
  url: string;
  credentials: SourceCredentials | null;
  limits: SourceLimits;
  send: SendRequest;
}

export function guardedSend(allowPrivate: boolean): SendRequest {
  return (url, init) => safeFetch(url, init, { allowPrivate, httpsOnly: true, followRedirects: false });
}

interface GitRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
}

export class GitHttp {
  /** Why the last operation failed. The library wraps or hides the errors it gets. */
  failure: SourceErrorCode | null = null;
  received = 0;

  private readonly origin: string;
  private readonly abort = new AbortController();
  private windowBytes = 0;
  private transferring = false;
  private readonly watch: NodeJS.Timeout;

  constructor(private readonly options: GitHttpOptions) {
    this.origin = new URL(options.url).origin;
    this.watch = setInterval(() => {
      if (this.transferring && this.windowBytes < options.limits.slowBytes) {
        this.failure ??= 'TOO_SLOW';
        this.abort.abort();
      }
      this.windowBytes = 0;
    }, options.limits.slowWindowMs);
  }

  /** Nothing is expected from the server while the library works on what it got. */
  idle(): void {
    this.transferring = false;
  }

  close(): void {
    clearInterval(this.watch);
    this.abort.abort();
  }

  /** The `http` client isomorphic-git asks for. */
  readonly request = async ({ url, method = 'GET', headers = {}, body }: GitRequest) => {
    const target = new URL(url);
    if (target.origin !== this.origin) throw this.failed('REDIRECT');

    const { credentials, send, limits } = this.options;
    const init: RequestInit = {
      method,
      headers: {
        ...headers,
        // GitHub serves git only to clients that say they are git.
        'user-agent': 'git/2.0 (LogTide)',
        'accept-encoding': 'identity',
        ...(credentials
          ? {
              authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.token}`).toString('base64')}`,
            }
          : {}),
      },
      signal: this.abort.signal,
    };
    if (body) {
      const parts: Uint8Array[] = [];
      for await (const part of body) parts.push(part);
      init.body = Buffer.concat(parts);
    }

    this.windowBytes = 0;
    this.transferring = true;
    let response: Response;
    try {
      response = await send(url, init);
    } catch (error) {
      throw this.failed(error instanceof SsrfBlockedError ? blockedCode(error) : 'NETWORK');
    }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      throw this.failed(codeOfStatus(response.status, credentials !== null));
    }

    const answered: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      answered[name] = value;
    });
    const isRefs = target.pathname.endsWith('/info/refs');
    const counted = isRefs
      ? this.count(response, limits.refsBytes, 'REPOSITORY_TOO_LARGE')
      : this.count(response, limits.downloadBytes, 'DOWNLOAD_TOO_LARGE');
    return {
      url,
      method,
      statusCode: 200,
      statusMessage: 'OK',
      headers: answered,
      body: this.guard(isRefs ? counted : filterPackets(counted, limits.packets)),
    };
  };

  private failed(code: SourceErrorCode): SourceError {
    this.failure ??= code;
    return new SourceError(this.failure);
  }

  private async *count(response: Response, limit: number, tooLarge: SourceErrorCode): AsyncGenerator<Uint8Array> {
    if (!response.body) return;
    let here = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      if (this.abort.signal.aborted) throw new SourceError(this.failure ?? 'NETWORK');
      here += chunk.length;
      this.received += chunk.length;
      this.windowBytes += chunk.length;
      if (memoryToDownload(this.received) > this.options.limits.memoryBytes) throw new SourceError('NOT_ENOUGH_MEMORY');
      if (here > limit) throw new SourceError(tooLarge);
      if (this.received > this.options.limits.downloadBytes) throw new SourceError('DOWNLOAD_TOO_LARGE');
      yield chunk;
    }
  }

  /** Whatever breaks the body, the reason is kept and the text is not. */
  private async *guard(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    try {
      yield* body;
    } catch (error) {
      throw this.failed(error instanceof SourceError ? error.code : 'NETWORK');
    } finally {
      this.transferring = false;
    }
  }
}

function blockedCode(error: SsrfBlockedError): SourceErrorCode {
  return /resolve/i.test(error.message) && !/blocked address/i.test(error.message) ? 'NETWORK' : 'BLOCKED';
}

function codeOfStatus(status: number, withCredentials: boolean): SourceErrorCode {
  if (status >= 300 && status < 400) return 'REDIRECT';
  // Azure DevOps answers 203 with its sign-in page. Without a token most
  // servers say 401 for a private repository and for one that does not exist.
  if (status === 401 || status === 403 || status === 203) return withCredentials ? 'AUTH' : 'NOT_FOUND';
  if (status === 404 || status === 410) return 'NOT_FOUND';
  return 'SERVER_ERROR';
}
