import type { ErrorGroup, ErrorGroupEvent, ErrorGroupIssue, ErrorGroupTrendBucket, StackFrameRecord } from '@logtide/shared';
import { truncateLog } from '../output.js';

export const MAX_RAW_STACK_CHARS = 4000;
export const MAX_CODE_CONTEXT_LINES = 7;
export const MAX_CODE_LINE_CHARS = 300;
export const MAX_LIST_MESSAGE_CHARS = 500;
export const MAX_DETAIL_MESSAGE_CHARS = 4000;
export const MAX_FRAMES_PER_EVENT = 30;

function cut(text: string | null, max: number): string | null {
  return text !== null && text.length > max ? `${text.slice(0, max)}...` : text;
}

const iso = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

const ISSUE_NOTES: Partial<Record<ErrorGroupIssue['state'], string>> = {
  creating: 'The tracker is being asked right now.',
  needs_check:
    'The tracker gave no clear answer: the issue may exist. A person looks for it in the tracker, then links it with link_error_issue or tries again in LogTide.',
};

/** The issue in the tracker. The attempt id stays out: only a person tries again, in the app. */
export function viewIssue(issue: ErrorGroupIssue) {
  return {
    state: issue.state,
    tracker: issue.provider,
    destination: issue.destinationName,
    key: issue.key,
    url: issue.url,
    issueState: issue.issueState,
    ...(ISSUE_NOTES[issue.state] && { note: ISSUE_NOTES[issue.state] }),
  };
}

/** Group fields an agent needs. Assignee and resolver are display names only, never emails. */
export function viewErrorGroup(g: ErrorGroup, messageLimit: number = MAX_LIST_MESSAGE_CHARS) {
  return {
    id: g.id,
    projectId: g.projectId,
    projectName: g.projectName ?? null,
    exceptionType: g.exceptionType,
    exceptionMessage: cut(g.exceptionMessage, messageLimit),
    language: g.language,
    status: g.status,
    occurrenceCount: g.occurrenceCount,
    firstSeen: iso(g.firstSeen),
    lastSeen: iso(g.lastSeen),
    affectedServices: g.affectedServices,
    assignee: g.assignedTo ? (g.assignedToName ?? null) : null,
    resolvedBy: g.resolvedByName ?? null,
    resolvedAt: iso(g.resolvedAt),
    regressedAt: iso(g.regressedAt),
    ignoredUntil: iso(g.ignoredUntil),
    ignoreUntilCount: g.ignoreUntilCount ?? null,
    sampleLogId: g.sampleLogId,
    issue: g.issue ? viewIssue(g.issue) : null,
  };
}

export function viewTrend(trend: ErrorGroupTrendBucket[]) {
  return trend.map((b) => ({ timestamp: iso(b.timestamp), count: b.count }));
}

/** At most MAX_CODE_CONTEXT_LINES lines: the failing line plus the nearest lines around it. */
function viewCodeContext(raw: Record<string, unknown> | null) {
  if (!raw) return null;
  const strs = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => cut(x, MAX_CODE_LINE_CHARS) as string) : [];
  const pre = strs(raw.pre);
  const post = strs(raw.post);
  const line = typeof raw.line === 'string' ? cut(raw.line, MAX_CODE_LINE_CHARS) : null;
  const budget = MAX_CODE_CONTEXT_LINES - (line === null ? 0 : 1);
  const postN = Math.min(post.length, Math.floor(budget / 2));
  const preN = Math.min(pre.length, budget - postN);
  const postFinal = Math.min(post.length, budget - preN);
  return {
    pre: preN > 0 ? pre.slice(pre.length - preN) : [],
    line,
    post: post.slice(0, postFinal),
  };
}

export function viewFrame(f: StackFrameRecord) {
  return {
    file: f.filePath,
    function: f.functionName,
    line: f.lineNumber,
    column: f.columnNumber,
    inApp: f.isAppCode,
    codeContext: viewCodeContext(f.codeContext),
  };
}

export function viewErrorEvent(e: ErrorGroupEvent) {
  const raw = e.exception.rawStackTrace ?? '';
  const log = e.log
    ? truncateLog({
        id: e.log.id,
        time: iso(e.log.time),
        service: e.log.service,
        level: e.log.level,
        message: e.log.message,
        traceId: e.log.traceId,
        spanId: e.log.spanId,
        metadata: e.log.metadata ?? undefined,
      })
    : null;
  return {
    id: e.cursor,
    occurredAt: iso(e.exception.createdAt),
    exceptionType: e.exception.exceptionType,
    exceptionMessage: cut(e.exception.exceptionMessage, MAX_DETAIL_MESSAGE_CHARS),
    rawStackTrace:
      raw.length > MAX_RAW_STACK_CHARS
        ? `${raw.slice(0, MAX_RAW_STACK_CHARS)} ...[truncated, ${(raw.length - MAX_RAW_STACK_CHARS).toLocaleString('en-US')} more chars]`
        : raw,
    frames: e.frames.slice(0, MAX_FRAMES_PER_EVENT).map(viewFrame),
    ...(e.frames.length > MAX_FRAMES_PER_EVENT ? { framesTruncated: true } : {}),
    log,
  };
}
