import type {
  BatchLogResult,
  BatchResult,
  ExecutorResult,
  ExtractedFields,
  FieldOrigin,
  GrokStep,
  LogForPipeline,
  ParserStep,
  GeoIpStep,
  PipelineStep,
  StepFailure,
} from './types.js';
import { runBuiltinParser } from './parsers/index.js';
import { expandGrok, readGrokFields } from './parsers/grok-engine.js';
import { runGeoIpStep, hitHostField } from './steps/geoip.js';
import { grokPool, type GrokBatchResult } from './grok-pool.js';
import {
  BATCH_BUDGET_MS,
  MAX_CONSECUTIVE_TIMEOUTS,
  QUEUE_WAIT_MS,
  SUSPEND_MS,
  YIELD_EVERY_LOGS,
  YIELD_EVERY_MS,
} from './limits.js';

export interface ExecuteOptions {
  organizationId: string;
  /** Without it (preview) expired batches are not counted against a pipeline. */
  pipelineId?: string;
}

const NO_TIME = 'The pipeline ran out of time on this batch';
const NO_THREAD = 'No capacity to run the pattern, try again later';
const SLOW_PATTERN = 'The pattern took too long';
const SUSPENDED_PATTERN = 'The pattern is suspended for a while because it took too long';
const SUSPENDED_PIPELINE = 'The grok steps are suspended for a while because the pipeline kept running out of time';

export class PipelineExecutor {
  /** One log, for the preview of a pasted text. */
  static async execute(
    log: LogForPipeline,
    steps: PipelineStep[],
    opts: ExecuteOptions = { organizationId: '' }
  ): Promise<ExecutorResult> {
    const { logs } = await this.executeBatch([log], steps, opts);
    const [result] = logs;
    return {
      steps: result.steps.map((step, i) => ({ step: steps[i], ...step })),
      merged: result.merged,
    };
  }

  /**
   * Runs each step over the whole batch before the next one. Never rejects: a
   * step that fails leaves its fields out and is reported in `failures`.
   *
   * A field belongs to the first step that sets it, and later steps read the
   * extracted value rather than the received one. Logs and steps are not
   * modified, and the steps are the ones the array holds when this is called.
   */
  static async executeBatch(
    logs: LogForPipeline[],
    steps: PipelineStep[],
    opts: ExecuteOptions
  ): Promise<BatchResult> {
    if (logs.length === 0) return { logs: [], failures: [] };
    return new BatchRun(logs, structuredClone(steps), opts).run();
  }
}

/** The state of one batch going through the steps. */
class BatchRun {
  private readonly results: BatchLogResult[];
  private readonly failures: StepFailure[] = [];

  /** Execution time so far: our turns on the event loop plus the grok threads. */
  private usedMs = 0;
  private waitedMs = 0;
  private turnStartedAt = performance.now();
  private logsThisTurn = 0;

  private overloaded = false;
  private grokExpired = false;
  private grokRan = false;

  constructor(
    private readonly logs: LogForPipeline[],
    private readonly steps: PipelineStep[],
    private readonly opts: ExecuteOptions
  ) {
    this.results = logs.map(() => ({ merged: {}, origins: {}, steps: [] }));
  }

  async run(): Promise<BatchResult> {
    const patterns = grokSignature(this.steps);
    const suspended = this.opts.pipelineId !== undefined && isPipelineSuspended(this.opts.pipelineId, patterns);

    for (let stepIndex = 0; stepIndex < this.steps.length; stepIndex++) {
      const step = this.steps[stepIndex];
      for (const result of this.results) result.steps.push({ extracted: {} });

      if (step.type === 'grok') {
        if (suspended) this.failAll(stepIndex, 'timeout', SUSPENDED_PIPELINE);
        else await this.runGrok(step, stepIndex);
      } else {
        await this.runHere(step, stepIndex);
      }
    }

    if (this.opts.pipelineId !== undefined && !suspended) {
      if (this.grokExpired) countExpiredBatch(this.opts.pipelineId, patterns);
      else if (this.grokRan && !this.overloaded) countGoodBatch(this.opts.pipelineId);
    }
    return { logs: this.results, failures: this.failures };
  }

  // -------------------------------------------------------------------------
  // Steps
  // -------------------------------------------------------------------------

  /** Parsers and geoip run on this thread, giving way to other work. */
  private async runHere(step: ParserStep | GeoIpStep, stepIndex: number): Promise<void> {
    for (let i = 0; i < this.logs.length; i++) {
      if (this.logsThisTurn >= YIELD_EVERY_LOGS || this.turnMs() >= YIELD_EVERY_MS) await this.giveWay();
      if (this.leftMs() <= 0) {
        for (let rest = i; rest < this.logs.length; rest++) this.fail(rest, stepIndex, 'timeout', NO_TIME);
        return;
      }
      this.logsThisTurn++;
      try {
        if (step.type === 'parser') {
          const extracted = runBuiltinParser(step, this.logs[i].message);
          if (extracted) this.merge(i, extracted, { source: 'message', from: 'message', stepIndex });
        } else {
          const { value: ip, from } = this.read(i, step.field);
          if (typeof ip !== 'string' || !ip) continue;
          const extracted = await runGeoIpStep(step, { ...this.logs[i], metadata: this.geoInput(i, step) });
          this.merge(i, extracted, { source: step.field, from, stepIndex });
        }
      } catch (err) {
        this.fail(i, stepIndex, 'error', errorText(err));
      }
    }
  }

  private async runGrok(step: GrokStep, stepIndex: number): Promise<void> {
    if (this.overloaded) return this.failAll(stepIndex, 'overload', NO_THREAD);
    if (this.leftMs() <= 0) {
      this.grokExpired = true;
      return this.failAll(stepIndex, 'timeout', NO_TIME);
    }

    let result: GrokBatchResult;
    let fields: ReturnType<typeof expandGrok>['fields'];
    const inputs: Array<{ logIndex: number; origin: FieldOrigin }> = [];
    try {
      const expanded = expandGrok(step.pattern);
      fields = expanded.fields;
      const values: string[] = [];
      for (let i = 0; i < this.logs.length; i++) {
        const input = this.grokInput(i, step, stepIndex);
        if (!input) continue;
        inputs.push({ logIndex: i, origin: input.origin });
        values.push(input.value);
      }
      const budgetMs = this.leftMs();
      this.endTurn();
      try {
        result = await grokPool.run({
          organizationId: this.opts.organizationId,
          source: expanded.source,
          // Nothing to extract: only find out whether the pattern is valid.
          values: fields.length > 0 ? values : [],
          budgetMs,
          waitMs: Math.max(0, QUEUE_WAIT_MS - this.waitedMs),
        });
      } finally {
        this.startTurn();
      }
      this.usedMs += result.elapsedMs;
      this.waitedMs += result.waitedMs;
      if (result.outcome === 'timeout' && result.elapsedMs >= budgetMs) this.grokExpired = true;
    } catch (err) {
      return this.failAll(stepIndex, 'error', errorText(err));
    }

    if (result.outcome === 'overload') this.overloaded = true;
    else this.grokRan = true;
    if (result.outcome === 'invalid') {
      return this.failAll(stepIndex, 'error', 'Invalid grok pattern: not a valid regular expression');
    }
    if (fields.length === 0) {
      if (result.outcome !== 'ok') this.failAll(stepIndex, ...grokFailure(result.outcome));
      return;
    }

    inputs.forEach(({ logIndex, origin }, k) => {
      const groups = result.groups[k];
      if (groups) this.merge(logIndex, readGrokFields(fields, groups), origin);
      else if (groups === undefined) this.fail(logIndex, stepIndex, ...grokFailure(result.outcome));
    });
  }

  /** The text a grok step reads, null when its source is not a text. */
  private grokInput(i: number, step: GrokStep, stepIndex: number): { value: string; origin: FieldOrigin } | null {
    if (step.source) {
      const { value, from } = this.read(i, step.source);
      if (value !== undefined && value !== null) {
        if (typeof value === 'object') return null;
        return { value: String(value), origin: { source: step.source, from, stepIndex } };
      }
    }
    return { value: this.logs[i].message, origin: { source: 'message', from: 'message', stepIndex } };
  }

  /** Only the keys the step reads: the metadata of a log can be large. */
  private geoInput(i: number, step: GeoIpStep): Record<string, unknown> {
    const keys = [step.field];
    if (step.hit) keys.push(hitHostField(step.hit));
    if (step.hit?.roleField) keys.push(step.hit.roleField);
    return Object.fromEntries(keys.map((key) => [key, this.read(i, key).value]));
  }

  // -------------------------------------------------------------------------
  // Fields
  // -------------------------------------------------------------------------

  private read(i: number, key: string): { value: unknown; from: 'metadata' | 'extracted' } {
    const { merged } = this.results[i];
    if (Object.hasOwn(merged, key)) return { value: merged[key], from: 'extracted' };
    const metadata = this.logs[i].metadata;
    return { value: metadata && Object.hasOwn(metadata, key) ? metadata[key] : undefined, from: 'metadata' };
  }

  private merge(i: number, extracted: Record<string, unknown>, origin: FieldOrigin): void {
    const result = this.results[i];
    const own: ExtractedFields = result.steps[origin.stepIndex].extracted;
    for (const [key, value] of Object.entries(extracted)) {
      // Assigning __proto__ would replace the prototype instead of adding a
      // key; an undefined value would erase a received one when stored.
      if (key === '__proto__' || value === undefined) continue;
      own[key] = value;
      if (Object.hasOwn(result.merged, key)) continue;
      result.merged[key] = value;
      result.origins[key] = origin;
    }
  }

  // -------------------------------------------------------------------------
  // Failures
  // -------------------------------------------------------------------------

  private fail(i: number, stepIndex: number, reason: StepFailure['reason'], message: string): void {
    this.results[i].steps[stepIndex].error = message;
    const known = this.failures.find((f) => f.stepIndex === stepIndex && f.reason === reason);
    if (known) known.count++;
    else this.failures.push({ stepIndex, reason, count: 1, message });
  }

  private failAll(stepIndex: number, reason: StepFailure['reason'], message: string): void {
    for (let i = 0; i < this.logs.length; i++) this.fail(i, stepIndex, reason, message);
  }

  // -------------------------------------------------------------------------
  // Time
  // -------------------------------------------------------------------------

  private turnMs(): number {
    return performance.now() - this.turnStartedAt;
  }

  private leftMs(): number {
    return BATCH_BUDGET_MS - this.usedMs - this.turnMs();
  }

  private endTurn(): void {
    this.usedMs += this.turnMs();
  }

  private startTurn(): void {
    this.turnStartedAt = performance.now();
    this.logsThisTurn = 0;
  }

  /** Time other work takes in between is not charged to this batch. */
  private async giveWay(): Promise<void> {
    this.endTurn();
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.startTurn();
  }
}

function grokFailure(outcome: GrokBatchResult['outcome']): [StepFailure['reason'], string] {
  if (outcome === 'overload') return ['overload', NO_THREAD];
  if (outcome === 'timeout') return ['timeout', SLOW_PATTERN];
  if (outcome === 'suspended') return ['timeout', SUSPENDED_PATTERN];
  return ['error', 'The pattern could not be run on this value'];
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Pipelines that keep running out of time
// ---------------------------------------------------------------------------

interface PipelineTimeouts {
  /** The grok steps this is about: editing them starts afresh. */
  patterns: string;
  inARow: number;
  suspendedUntil: number;
}

const MAX_TRACKED_PIPELINES = 1_000;
const pipelineTimeouts = new Map<string, PipelineTimeouts>();

function grokSignature(steps: PipelineStep[]): string {
  return JSON.stringify(steps.flatMap((s) => (s.type === 'grok' ? [[s.pattern, s.source ?? '']] : [])));
}

function isPipelineSuspended(pipelineId: string, patterns: string): boolean {
  const entry = pipelineTimeouts.get(pipelineId);
  if (!entry || entry.suspendedUntil === 0) return false;
  if (entry.patterns === patterns && Date.now() < entry.suspendedUntil) return true;
  pipelineTimeouts.delete(pipelineId);
  return false;
}

function countGoodBatch(pipelineId: string): void {
  // A batch that started before the suspension does not lift it.
  if (pipelineTimeouts.get(pipelineId)?.suspendedUntil === 0) pipelineTimeouts.delete(pipelineId);
}

function countExpiredBatch(pipelineId: string, patterns: string): void {
  const known = pipelineTimeouts.get(pipelineId);
  const inARow = known?.patterns === patterns ? known.inARow + 1 : 1;
  pipelineTimeouts.delete(pipelineId);
  if (pipelineTimeouts.size >= MAX_TRACKED_PIPELINES) {
    const oldest = pipelineTimeouts.keys().next().value;
    if (oldest !== undefined) pipelineTimeouts.delete(oldest);
  }
  pipelineTimeouts.set(pipelineId, {
    patterns,
    inARow,
    suspendedUntil: inARow >= MAX_CONSECUTIVE_TIMEOUTS ? Date.now() + SUSPEND_MS : 0,
  });
}
