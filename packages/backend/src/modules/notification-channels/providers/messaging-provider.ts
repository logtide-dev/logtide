/** A channel whose request is built at send time, so its secret is never stored with the delivery. */
import type { ChannelMessage } from '../../webhooks/types.js';

export interface ProviderRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: unknown;
}

export interface MessagingProvider {
  buildRequest(config: any, message: ChannelMessage): ProviderRequest;
  /** The service's answer in plain words. The result is scrubbed of secrets by the caller. */
  explainError(status: number, body: string): string;
  /** Shortest wait before a retry, when the service asks for one. */
  retryDelayMs?(status: number, body: string): number | undefined;
  /** Whether a refused request is worth another try; by default 5xx and 429. */
  retryable?(status: number): boolean;
}

/** A provider as registered: it can also tell a usable config from a broken one. */
export interface RegisteredProvider extends MessagingProvider {
  isValid(config: any): boolean;
}
