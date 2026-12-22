import type { ChannelDisplayType } from '@logtide/shared';

export type MessagingTypeId = Extract<ChannelDisplayType, 'telegram' | 'pushover' | 'ntfy' | 'jsm'>;

export interface MessagingField {
  key: string;
  label: string;
  /** Never sent back by the server: blank on edit keeps the saved value. */
  secret?: boolean;
  optional?: boolean;
  placeholder: string;
  hint?: string;
}

export const MESSAGING_FIELDS: Record<MessagingTypeId, MessagingField[]> = {
  telegram: [
    { key: 'botToken', label: 'Bot token', secret: true, placeholder: '123456:ABC-DEF...', hint: 'Token of the bot, from BotFather' },
    { key: 'chatId', label: 'Chat ID', placeholder: '-1001234567890 or @channelname', hint: 'The bot must be a member of the chat' },
    { key: 'topicId', label: 'Topic ID', optional: true, placeholder: 'Only for groups with topics' },
  ],
  pushover: [
    { key: 'userKey', label: 'User key', secret: true, placeholder: 'Your user or group key' },
    { key: 'appToken', label: 'Application token', secret: true, placeholder: 'API token of your Pushover application' },
  ],
  ntfy: [
    { key: 'serverUrl', label: 'Server URL', placeholder: 'https://ntfy.sh' },
    { key: 'topic', label: 'Topic', placeholder: 'logtide-alerts', hint: 'Letters, numbers, underscores and dashes' },
    { key: 'token', label: 'Access token', secret: true, optional: true, placeholder: 'Only for protected topics' },
  ],
  jsm: [
    { key: 'apiKey', label: 'API key', secret: true, placeholder: 'Key of an API integration', hint: 'From the Integrations page of an operations team' },
  ],
};

export function isMessagingType(type: string | null): type is MessagingTypeId {
  return !!type && type in MESSAGING_FIELDS;
}
