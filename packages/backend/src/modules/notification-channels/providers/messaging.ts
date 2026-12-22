/** The channel types rendered at send time. */
import type { MessagingKind } from '../../webhooks/types.js';
import type { RegisteredProvider } from './messaging-provider.js';
import { telegramProvider } from './telegram-provider.js';
import { pushoverProvider } from './pushover-provider.js';
import { ntfyProvider } from './ntfy-provider.js';
import { jsmProvider } from './jsm-provider.js';

export const messagingProviders: Record<MessagingKind, RegisteredProvider> = {
  telegram: telegramProvider,
  pushover: pushoverProvider,
  ntfy: ntfyProvider,
  jsm: jsmProvider,
};

export function isMessagingType(type: string): type is MessagingKind {
  return Object.hasOwn(messagingProviders, type);
}
