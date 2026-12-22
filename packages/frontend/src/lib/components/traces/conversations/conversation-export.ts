import type { ConversationTurn, ConversationTurnsResponse } from '$lib/api/traces';
import { formatTimestamp } from '$lib/utils/datetime';
import { costExplanation, costLabel } from '../cost';
import { formatDuration } from '../format';

export interface ConversationExportInput {
  data: ConversationTurnsResponse;
  /** The turns as the page shows them. */
  turns: ConversationTurn[];
  /** The label of a turn's project; null when the page shows none. */
  projectName: (turn: ConversationTurn) => string | null;
  medianMs: number | null;
}

const fmt = (n: number) => n.toLocaleString('en-US');
const CUT = 'Cut here, the full text is in the trace.';

/** What the page leaves out of the conversation, in words. */
function notesOf({ data, turns }: ConversationExportInput): string[] {
  const notes: string[] = [];
  if (data.summary.sampled) notes.push('This project samples its traces, so some turns were not stored.');
  if (turns.length < data.total) notes.push(`Holds ${fmt(turns.length)} of ${fmt(data.total)} turns.`);
  return notes;
}

const cost = (value: ConversationTurn['cost']) =>
  value ? { label: costLabel(value), explanation: costExplanation(value) || null } : null;

/** The page as data: the same fields, the same cuts, nothing read again. */
export function conversationDocument(input: ConversationExportInput) {
  const { data, turns, projectName, medianMs } = input;
  const s = data.summary;
  return {
    conversationId: data.id,
    summary: {
      firstAt: s.firstAt,
      lastAt: s.lastAt,
      turns: s.turns,
      modelCalls: s.calls,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cost: cost(s.cost),
      medianTurnMs: medianMs,
      errors: s.errors,
    },
    notes: notesOf(input),
    turns: turns.map((t) => ({
      index: t.index,
      project: projectName(t),
      traceId: t.traceId,
      startedAt: t.startedAt,
      durationMs: t.durationMs,
      modelCalls: t.calls,
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      cost: t.cost && (t.cost.usd !== null || t.cost.partial) ? cost(t.cost) : null,
      models: t.models,
      errors: t.errors,
      tools: t.tools.map((x) => ({ name: x.name, durationMs: x.durationMs, failed: x.error })),
      question: t.question,
      questionCut: t.questionTruncated,
      answer: t.answer,
      answerCut: t.answerTruncated,
    })),
  };
}

export function conversationJson(input: ConversationExportInput): string {
  return JSON.stringify(conversationDocument(input), null, 2);
}

/** Times are written as the page shows them, with their zone. */
const at = (value: string) => formatTimestamp(value, { precision: 'second', withZone: true });

export function conversationText(input: ConversationExportInput): string {
  const doc = conversationDocument(input);
  const s = doc.summary;
  const lines = [`Conversation ${doc.conversationId}`, `${at(s.firstAt)} to ${at(s.lastAt)}`];
  lines.push(
    [
      `Turns: ${fmt(s.turns)}`,
      `Model calls: ${fmt(s.modelCalls)}`,
      `Input tokens: ${fmt(s.inputTokens)}`,
      `Output tokens: ${fmt(s.outputTokens)}`,
      `Cost: ${s.cost?.label ?? '-'}`,
      ...(s.medianTurnMs === null ? [] : [`Median turn: ${formatDuration(s.medianTurnMs)}`]),
      `Errors: ${fmt(s.errors)}`,
    ].join(', '),
  );
  if (s.cost?.explanation) lines.push(s.cost.explanation);
  lines.push(...doc.notes);

  for (const t of doc.turns) {
    lines.push('', `## Turn ${fmt(t.index)}${t.project ? ` (${t.project})` : ''}`);
    lines.push(
      [
        at(t.startedAt),
        formatDuration(t.durationMs),
        `${fmt(t.modelCalls)} model ${t.modelCalls === 1 ? 'call' : 'calls'}`,
        `${fmt(t.inputTokens + t.outputTokens)} tokens`,
        ...(t.cost ? [t.cost.label] : []),
        ...(t.models.length > 0 ? [t.models.join(', ')] : []),
        ...(t.errors > 0 ? [`${fmt(t.errors)} ${t.errors === 1 ? 'error' : 'errors'}`] : []),
        `trace ${t.traceId}`,
      ].join(', '),
    );
    lines.push('', 'User:', t.question ?? 'No user message recorded');
    if (t.questionCut) lines.push(CUT);
    if (t.tools.length > 0) {
      lines.push('', 'Tools:', ...t.tools.map((x) => `- ${x.name}, ${formatDuration(x.durationMs)}${x.failed ? ', failed' : ''}`));
    }
    lines.push('', 'Assistant:', t.answer ?? (t.errors > 0 ? 'This turn failed before an answer' : 'No answer recorded'));
    if (t.answerCut) lines.push(CUT);
  }
  return `${lines.join('\n')}\n`;
}
