import type { MessagingKind } from '../../webhooks/types.js';
import type { MessagingProvider } from './messaging-provider.js';

export const messagingProviders: Partial<Record<MessagingKind, MessagingProvider>> & {
  ntfy?: MessagingProvider;
} = { ntfy: undefined };
