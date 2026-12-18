/** The parts of a span a conversation is read from. */
export interface ConversationSpan {
  attributes: Record<string, unknown> | null | undefined;
  events: unknown;
}

export type ConversationRole = 'system' | 'user' | 'assistant' | 'tool';

export type ConversationPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; name: string; body: string }
  | { type: 'tool_result'; name: string; body: string }
  /** Images, files and anything this version does not know: named, never dropped. */
  | { type: 'other'; label: string };

export interface ConversationMessage {
  role: ConversationRole;
  /** The role as sent when it is not one of the four, e.g. a custom participant. */
  roleLabel?: string;
  parts: ConversationPart[];
  finishReason?: string;
}

export interface Conversation {
  input: ConversationMessage[];
  output: ConversationMessage[];
  /** Attributes that should hold messages but cannot be read, usually cut by a length limit of the SDK. */
  unreadable: string[];
}

type Dict = Record<string, unknown>;

const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

/** JSON text parsed, other values as they are, undefined for JSON that does not parse. */
function fromJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text.startsWith('[') && !text.startsWith('{')) return value;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Arguments and results: JSON indented, text as it is. */
function pretty(value: unknown): string {
  if (value === undefined || value === null) return '';
  const parsed = fromJson(value);
  if (typeof parsed === 'object' && parsed !== null) return JSON.stringify(parsed, null, 2);
  return String(value);
}

function roleOf(value: unknown): Pick<ConversationMessage, 'role' | 'roleLabel'> {
  const name = (str(value) ?? 'user').toLowerCase();
  if (name === 'system' || name === 'developer') return { role: 'system' };
  if (name === 'user' || name === 'human') return { role: 'user' };
  if (name === 'assistant' || name === 'ai' || name === 'model') return { role: 'assistant' };
  if (name === 'tool' || name === 'function') return { role: 'tool' };
  return { role: 'user', roleLabel: String(value) };
}

/** One content part, in the OpenTelemetry, OpenAI, Anthropic or Vercel AI SDK spelling. */
function partOf(raw: unknown): ConversationPart | null {
  if (typeof raw === 'string') return raw ? { type: 'text', text: raw } : null;
  if (!isDict(raw)) return null;
  const type = (str(raw.type) ?? 'text').replace(/-/g, '_');
  const fn = isDict(raw.function) ? raw.function : raw;
  if (type === 'text' || type === 'input_text' || type === 'output_text') {
    const text = str(raw.content) ?? str(raw.text);
    return text ? { type: 'text', text } : null;
  }
  if (type === 'reasoning' || type === 'thinking') {
    const text = str(raw.content) ?? str(raw.text) ?? str(raw.thinking);
    return text ? { type: 'reasoning', text } : null;
  }
  if (type === 'tool_call' || type === 'tool_use' || type === 'function') {
    return {
      type: 'tool_call',
      name: str(fn.name) ?? str(raw.toolName) ?? 'tool',
      body: pretty(fn.arguments ?? raw.args ?? raw.input),
    };
  }
  if (type === 'tool_call_response' || type === 'tool_result') {
    return {
      type: 'tool_result',
      name: str(raw.name) ?? str(raw.toolName) ?? '',
      body: pretty(raw.response ?? raw.result ?? raw.output ?? raw.content),
    };
  }
  return { type: 'other', label: [str(raw.modality) ?? type, str(raw.mime_type)].filter(Boolean).join(', ') };
}

function messageOf(raw: unknown, fallbackRole: ConversationRole): ConversationMessage | null {
  if (typeof raw === 'string') return raw ? { role: fallbackRole, parts: [{ type: 'text', text: raw }] } : null;
  if (!isDict(raw)) return null;
  const role: Pick<ConversationMessage, 'role' | 'roleLabel'> =
    raw.role === undefined ? { role: fallbackRole } : roleOf(raw.role);
  const content = raw.parts ?? raw.content;
  const parts: ConversationPart[] = [];
  for (const item of Array.isArray(content) ? content : [content]) {
    const part = partOf(item);
    if (!part) continue;
    // What a tool answered, sent as plain text.
    if (role.role === 'tool' && part.type === 'text') {
      parts.push({ type: 'tool_result', name: str(raw.name) ?? '', body: pretty(part.text) });
    } else parts.push(part);
  }
  if (Array.isArray(raw.tool_calls)) {
    for (const call of raw.tool_calls) {
      const part = partOf(isDict(call) ? { ...call, type: 'tool_call' } : call);
      if (part) parts.push(part);
    }
  }
  if (parts.length === 0) return null;
  const finishReason = str(raw.finish_reason);
  return { ...role, parts, ...(finishReason ? { finishReason } : {}) };
}

function messagesOf(list: unknown[], role: ConversationRole): ConversationMessage[] {
  return list.map((m) => messageOf(m, role)).filter((m): m is ConversationMessage => m !== null);
}

/**
 * Messages flattened into numbered attributes, e.g. `gen_ai.prompt.0.content`
 * or `llm.input_messages.0.message.tool_calls.0.tool_call.function.name`.
 */
function flattened(attrs: Dict, prefix: string): unknown[] {
  const emptyDict = () => Object.create(null) as Dict;
  const root = emptyDict();
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.startsWith(prefix)) continue;
    // The wrapper names go, so both spellings end up with the same shape.
    const path = key.slice(prefix.length).split('.').filter((p) => p !== 'message' && p !== 'tool_call');
    if (path.length < 2 || !/^\d+$/.test(path[0])) continue;
    let at = root;
    for (const step of path.slice(0, -1)) {
      if (!isDict(at[step])) at[step] = emptyDict();
      at = at[step] as Dict;
    }
    at[path[path.length - 1]] = value;
  }
  const inOrder = (d: Dict) =>
    Object.keys(d)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => d[k]);
  return inOrder(root).map((m) => (isDict(m) && isDict(m.tool_calls) ? { ...m, tool_calls: inOrder(m.tool_calls) } : m));
}

const EVENT_ROLES = new Map<string, ConversationRole>([
  ['gen_ai.system.message', 'system'],
  ['gen_ai.user.message', 'user'],
  ['gen_ai.assistant.message', 'assistant'],
  ['gen_ai.tool.message', 'tool'],
  ['gen_ai.choice', 'assistant'],
]);

interface SpanEvent {
  name: string;
  attributes: Dict;
}

function messagesFromEvents(events: SpanEvent[], output: boolean): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  for (const event of events) {
    const role = EVENT_ROLES.get(event.name);
    if (!role || (event.name === 'gen_ai.choice') !== output) continue;
    const body = fromJson(event.attributes.message);
    const source: Dict = { ...event.attributes, ...(isDict(body) ? body : {}) };
    if (!isDict(body) && body !== undefined) source.content ??= body;
    source.tool_calls = fromJson(source.tool_calls);
    if (typeof source.role !== 'string') delete source.role;
    const message = messageOf(source, role);
    if (message) messages.push(message);
  }
  return messages;
}

/** The first source with content wins: some SDKs record the same chat in two spellings. */
function firstWithContent(...sources: Array<() => ConversationMessage[]>): ConversationMessage[] {
  for (const source of sources) {
    const messages = source();
    if (messages.length > 0) return messages;
  }
  return [];
}

/** The chat recorded on a span, from the common instrumentations; null when it has none. */
export function spanConversation(span: ConversationSpan): Conversation | null {
  const events: SpanEvent[] = (Array.isArray(span.events) ? span.events : [])
    .filter(isDict)
    .map((e) => ({ name: str(e.name) ?? '', attributes: isDict(e.attributes) ? e.attributes : e }));
  // Newer instrumentations may put the same attributes on an event instead of the span.
  const details = events.filter((e) => e.name === 'gen_ai.client.inference.operation.details');
  const attrs: Dict = Object.assign({}, ...details.map((e) => e.attributes), span.attributes ?? {});
  const unreadable: string[] = [];

  /** An attribute with messages, as JSON or already parsed. */
  const read = (key: string, role: ConversationRole): ConversationMessage[] => {
    const value = attrs[key];
    if (value === undefined || value === null || value === '') return [];
    const parsed = fromJson(value);
    if (parsed === undefined) {
      unreadable.push(key);
      return [];
    }
    if (isDict(parsed) && Array.isArray(parsed.messages)) return messagesOf(parsed.messages, role);
    return messagesOf(Array.isArray(parsed) ? parsed : [parsed], role);
  };

  const system = (): ConversationMessage[] => {
    const key = 'gen_ai.system_instructions';
    if (attrs[key] === undefined) return [];
    const value = fromJson(attrs[key]);
    if (value === undefined) unreadable.push(key);
    return messagesOf([{ role: 'system', parts: value }], 'system');
  };

  const vercelResponse = (): ConversationMessage[] => {
    const calls = fromJson(attrs['ai.response.toolCalls']);
    return messagesOf([{ role: 'assistant', content: attrs['ai.response.text'], tool_calls: calls }], 'assistant');
  };

  const input = [
    ...system(),
    ...firstWithContent(
      () => read('gen_ai.input.messages', 'user'),
      () => messagesOf(flattened(attrs, 'gen_ai.prompt.'), 'user'),
      () => messagesOf(flattened(attrs, 'llm.input_messages.'), 'user'),
      () => read('ai.prompt.messages', 'user'),
      () => messagesFromEvents(events, false),
      () => read('gen_ai.prompt', 'user'),
      () => read('ai.prompt', 'user'),
    ),
  ];
  const output = firstWithContent(
    () => read('gen_ai.output.messages', 'assistant'),
    () => messagesOf(flattened(attrs, 'gen_ai.completion.'), 'assistant'),
    () => messagesOf(flattened(attrs, 'llm.output_messages.'), 'assistant'),
    vercelResponse,
    () => messagesFromEvents(events, true),
    () => read('gen_ai.completion', 'assistant'),
  );

  // A tool execution: what the model asked for, and what the tool answered.
  const tool = str(attrs['gen_ai.tool.name']) ?? 'tool';
  const args = attrs['gen_ai.tool.call.arguments'];
  const result = attrs['gen_ai.tool.call.result'];
  if (args !== undefined) input.push({ role: 'assistant', parts: [{ type: 'tool_call', name: tool, body: pretty(args) }] });
  if (result !== undefined) output.push({ role: 'tool', parts: [{ type: 'tool_result', name: tool, body: pretty(result) }] });

  return input.length + output.length + unreadable.length > 0 ? { input, output, unreadable } : null;
}
