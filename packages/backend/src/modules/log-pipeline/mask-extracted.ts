import { MaskedText, REDACTED, isMaskingLabel } from '../pii-masking/masked-text.js';
import { piiMaskingService, type CompiledRuleSet } from '../pii-masking/service.js';
import { MatchesNeededError, RegexBusyError, type RegexRun } from '../../utils/regex/match-run.js';
import { BatchClock } from './batch-clock.js';
import { storableFields } from './field-values.js';
import { expandGrok } from './parsers/grok-engine.js';
import { runBuiltinParser } from './parsers/index.js';
import { errorText, grokFailure, runOnPool } from './pipeline-executor.js';
import { buildHitField, hitHostField } from './steps/geoip.js';
import type {
  BatchLogResult,
  BatchResult,
  ExtractedFields,
  FieldOrigin,
  GeoIpStep,
  GrokStep,
  LogForPipeline,
  ParserStep,
  PipelineStep,
  StepFailure,
} from './types.js';

/** A log after masking, without the extracted fields. */
export interface MaskedLog {
  message: string;
  metadata?: Record<string, unknown> | null;
}

export interface MaskExtractedBatchInput {
  /** What executeBatch returned. */
  batch: BatchResult;
  /**
   * The logs of that batch, in the same order. `raw` is the log as the
   * pipeline read it: masking works in place, so a copy made before it.
   * `masked` is null for a log that is not going to be stored.
   */
  logs: Array<{ raw: LogForPipeline; masked: MaskedLog | null }>;
  /** The rules the logs were masked with. */
  ruleSet: CompiledRuleSet;
  /** The run the logs were masked with. Default: a new one. */
  masking?: RegexRun;
}

export interface MaskedFieldsResult {
  /** The fields to store for each log, in the order of the batch. */
  fields: ExtractedFields[];
  /** Logs that lost fields for a reason other than a rule that hides them. */
  failures: StepFailure[];
}

export interface MaskExtractedInput {
  raw: LogForPipeline;
  masked: MaskedLog;
  result: BatchLogResult;
  steps: PipelineStep[];
  organizationId: string;
  projectId: string;
  /** Default: the current rules. */
  ruleSet?: CompiledRuleSet;
}

/** maskExtractedBatch for one log. Throws when the rules cannot be read. */
export async function maskExtracted(input: MaskExtractedInput): Promise<ExtractedFields> {
  const { raw, masked, result, steps, organizationId, projectId } = input;
  const ruleSet = input.ruleSet ?? (await piiMaskingService.getRuleSet(organizationId, projectId));
  const run = { steps, organizationId, preview: true, usedMs: 0, waitedMs: 0 };
  const { fields } = await maskExtractedBatch({
    batch: { logs: [result], failures: [], run },
    logs: [{ raw, masked }],
    ruleSet,
  });
  return fields[0];
}

/**
 * Masks the fields a pipeline extracted from logs in clear. Fields that cannot
 * be masked are left out and reported in `failures`. Rejects only with
 * RegexBusyError, when there was no thread to run a rule on.
 *
 * The normal rules are not enough. `password=\S+` hides the value in the
 * message but not in a field `pwd` that holds the value alone. So when masking
 * changed the text a step read, a value stays only if it is still in sight there:
 * - parsers run again on the masked text, and what they find there too stays;
 * - grok would often not match it any more (`%{IPV4:ip}` on a masked address),
 *   so it runs again on the clear text to learn where each value was, and a
 *   value stays when masking did not touch that place;
 * - any other value stays only if the masked text shows it as many times as the
 *   clear one.
 */
export async function maskExtractedBatch(input: MaskExtractedBatchInput): Promise<MaskedFieldsResult> {
  const { batch, logs, ruleSet } = input;
  if (!piiMaskingService.hasRules(ruleSet)) {
    return { fields: batch.logs.map((log) => ({ ...log.merged })), failures: [] };
  }
  return new BatchMasker(batch, logs, ruleSet, input.masking ?? piiMaskingService.startRun(batch.run.organizationId)).run();
}

/** The fields one step gave to one log, read from a text that masking changed. */
interface ChangedLog {
  index: number;
  keys: string[];
  source: MaskedText;
  /** Parsers: what the step gives on the masked text. */
  again?: ExtractedFields;
  /** Grok: the fields read from a place that masking did not touch. */
  untouched?: Set<string>;
  /** Why grok could not run again. */
  notRun?: [StepFailure['reason'], string];
  /** Some value was hidden by the check on occurrences. */
  hidden: boolean;
}

// Not written in the text as they are: finding the same digits or word there
// says nothing about them.
const COMPUTED_FIELDS = new Set(['odoo:level', 'odoo:duration_ms', 'syslog:facility', 'syslog:severity']);

class BatchMasker {
  private readonly out: ExtractedFields[];
  private readonly failures: StepFailure[] = [];
  private readonly clock: BatchClock;

  constructor(
    private readonly batch: BatchResult,
    private readonly logs: MaskExtractedBatchInput['logs'],
    private readonly ruleSet: CompiledRuleSet,
    private readonly masking: RegexRun
  ) {
    this.out = batch.logs.map(() => ({}));
    this.clock = new BatchClock(batch.run.usedMs, batch.run.waitedMs);
  }

  /** Step by step, like the pipeline: a step can read the fields of the ones before it. */
  async run(): Promise<MaskedFieldsResult> {
    for (let stepIndex = 0; stepIndex < this.batch.run.steps.length; stepIndex++) {
      const step = this.batch.run.steps[stepIndex];
      const changed: ChangedLog[] = [];

      await this.each([...this.logs.keys()], (index) => {
        if (!this.logs[index].masked) return true;
        const keys = this.keysOf(index, stepIndex);
        if (keys.length === 0) return true;
        return this.guard(index, stepIndex, keys, () => {
          if (step.type === 'geoip') return this.maskGeo(index, stepIndex, step, keys);
          const source = this.source(index, this.batch.logs[index].origins[keys[0]]);
          // Every value can be read where it comes from: only the rules apply.
          if (!source.changed) Object.assign(this.out[index], this.applyRules(index, keys));
          else changed.push({ index, keys, source, hidden: false });
        });
      });
      // Logs that waited for a thread come last.
      changed.sort((a, b) => a.index - b.index);

      if (changed.length === 0 || step.type === 'geoip') continue;
      if (step.type === 'grok') await this.locateGrok(step, changed);
      await this.each(changed, (log) =>
        this.guard(log.index, stepIndex, log.keys, () => this.maskChanged(log, stepIndex, step))
      );
    }
    return { fields: this.out, failures: this.failures };
  }

  /** Does `work` for every item, again for those where it returned false once the matches they need are found. */
  private async each<T>(items: T[], work: (item: T) => boolean): Promise<void> {
    for (let pending = items; pending.length > 0; ) {
      const again: T[] = [];
      for (const item of pending) {
        if (this.clock.isTurnOver()) await this.clock.giveWay();
        this.masking.begin();
        if (!work(item)) again.push(item);
      }
      if (again.length > 0) await this.clock.pause(() => this.masking.resolve());
      pending = again;
    }
  }

  // -------------------------------------------------------------------------
  // Fields from a text that masking changed
  // -------------------------------------------------------------------------

  private async locateGrok(step: GrokStep, changed: ChangedLog[]): Promise<void> {
    const budgetMs = this.clock.leftMs();
    try {
      const { source } = expandGrok(step.pattern);
      const { organizationId, preview } = this.batch.run;
      const result =
        budgetMs > 0
          ? await runOnPool(this.clock, {
              organizationId,
              source,
              values: changed.map((log) => log.source.raw),
              budgetMs,
              positions: true,
              // Slower than the extraction: it must not be what suspends it.
              scope: preview ? 'positions-preview' : 'positions',
            })
          : null;
      await this.each([...changed.entries()], ([i, log]) => {
        const found = result?.ranges?.[i];
        if (!found) {
          log.notRun = grokFailure(result?.outcome ?? 'timeout');
          return true;
        }
        return this.unlessNeeded(() => {
          const kept = piiMaskingService.untouchedRanges(this.ruleSet, log.source.raw, log.source.masked, this.masking) ?? [];
          log.untouched = new Set(log.keys.filter((key) => isWithin(own(found, key), kept)));
        });
      });
    } catch (err) {
      if (err instanceof RegexBusyError) throw err;
      for (const log of changed) log.notRun = ['error', errorText(err)];
    }
  }

  private maskChanged(log: ChangedLog, stepIndex: number, step: ParserStep | GrokStep): void {
    const { index, keys, source } = log;
    if (step.type === 'parser') log.again = storableFields(runBuiltinParser(step, source.masked) ?? {});

    const { merged, matched } = this.batch.logs[index];
    const ruled = this.applyRules(index, keys);
    const fields: ExtractedFields = {};
    for (const key of keys) {
      const again = own(log.again, key);
      if (step.type === 'parser' && step.parser === 'json') {
        if (again === undefined && !source.shows(`${JSON.stringify(key)}:`)) this.dropKey(log, key, fields);
        else fields[key] = maskJson(key, merged[key], ruled[key], again, log);
        continue;
      }
      if (step.type === 'parser' && step.parser === 'logfmt' && again === undefined && !source.shows(`${key}=`)) {
        this.dropKey(log, key, fields);
        continue;
      }
      const computed = step.type === 'parser' && COMPUTED_FIELDS.has(`${step.parser}:${key}`);
      fields[key] = maskLeaf(merged[key], ruled[key], again, log, (value, unchanged) => {
        if (computed) return false;
        if (log.untouched?.has(key)) return true;
        if (!unchanged) return source.includes(String(value));
        return source.shows((matched && own(matched, key)) ?? String(value));
      });
    }
    Object.assign(this.out[index], fields);

    if (log.hidden && log.notRun) this.fail(stepIndex, ...log.notRun);
    else if (log.hidden && source.exhausted) {
      this.fail(stepIndex, 'error', 'The log has too many fields to check against its masked text');
    }
  }

  /**
   * The name of the field is hidden. When the masked text gives what is left
   * of it with a label as value, that is stored; otherwise the field is not.
   */
  private dropKey(log: ChangedLog, key: string, fields: ExtractedFields): void {
    log.hidden = true;
    const { merged } = this.batch.logs[log.index];
    const received = this.logs[log.index].raw.metadata;
    for (const [name, value] of Object.entries(log.again ?? {})) {
      if (!name || !key.includes(name) || !isMaskingLabel(value)) continue;
      if (Object.hasOwn(merged, name) || own(received, name) !== undefined) continue;
      fields[name] = value;
    }
  }

  // -------------------------------------------------------------------------
  // Geoip
  // -------------------------------------------------------------------------

  /**
   * The place stays even when the address is masked (owner's decision), so
   * geoip fields only go through the rules. What could give a hidden value
   * back is taken from the masked fields: the address and the hit.
   */
  private maskGeo(index: number, stepIndex: number, step: GeoIpStep, keys: string[]): void {
    const { merged, steps } = this.batch.logs[index];
    const fields = this.applyRules(index, keys);

    const geo = own(fields, step.target);
    if (isObject(geo)) {
      const address = (merged[step.target] as Record<string, unknown>).ip;
      const source = this.maskedInput(index, step.field, stepIndex);
      const redactedByName = isMaskingLabel(geo.ip) && geo.ip.startsWith('[REDACTED');
      if (source !== address && !redactedByName) geo.ip = source ?? REDACTED;
    }

    const hitKey = `${step.target}_hit`;
    if (step.hit && Object.hasOwn(fields, hitKey)) {
      delete fields[hitKey];
      const labelKey = `${step.target}_label`;
      const label = own(fields, labelKey) ?? steps[stepIndex].extracted[labelKey];
      const names = [hitHostField(step.hit), ...(step.hit.roleField ? [step.hit.roleField] : [])];
      const masked = Object.fromEntries(names.map((name) => [name, this.maskedInput(index, name, stepIndex)]));
      const hit = buildHitField(step.hit, String(label), masked);
      if (hit !== null) Object.assign(fields, piiMaskingService.applyRules(this.ruleSet, { [hitKey]: hit }, this.masking));
    }

    Object.assign(this.out[index], fields);
  }

  /** What a step read under `key`, after masking. */
  private maskedInput(index: number, key: string, stepIndex: number): unknown {
    const { origins } = this.batch.logs[index];
    if (Object.hasOwn(origins, key) && origins[key].stepIndex < stepIndex) return own(this.out[index], key);
    return own(this.logs[index].masked!.metadata, key);
  }

  // -------------------------------------------------------------------------
  // Shared
  // -------------------------------------------------------------------------

  private keysOf(index: number, stepIndex: number): string[] {
    const { merged, origins } = this.batch.logs[index];
    return Object.keys(merged).filter((key) => origins[key].stepIndex === stepIndex);
  }

  private applyRules(index: number, keys: string[]): ExtractedFields {
    const { merged } = this.batch.logs[index];
    return piiMaskingService.applyRules(this.ruleSet, Object.fromEntries(keys.map((key) => [key, merged[key]])), this.masking);
  }

  /**
   * The text a step read, before and after masking. For the field of an
   * earlier step the masked text is what is stored of it, already checked, so
   * there is no need to go further back.
   */
  private source(index: number, origin: FieldOrigin): MaskedText {
    const { raw, masked } = this.logs[index];
    if (origin.from === 'message') return new MaskedText(raw.message, masked!.message);
    const [before, after] =
      origin.from === 'metadata' ? [raw.metadata, masked!.metadata] : [this.batch.logs[index].merged, this.out[index]];
    return new MaskedText(asText(own(before, origin.source)), asText(own(after, origin.source)));
  }

  /** False when `work` stopped because the rules have to run on a thread first. */
  private unlessNeeded(work: () => void): boolean {
    try {
      work();
      return true;
    } catch (err) {
      if (err instanceof MatchesNeededError) return false;
      throw err;
    }
  }

  /**
   * A log whose fields cannot be masked loses the ones of this step, nothing
   * else. False when the work has to be done again.
   */
  private guard(index: number, stepIndex: number, keys: string[], work: () => void): boolean {
    try {
      return this.unlessNeeded(work);
    } catch (err) {
      for (const key of keys) delete this.out[index][key];
      this.fail(stepIndex, 'error', errorText(err));
      return true;
    }
  }

  private fail(stepIndex: number, reason: StepFailure['reason'], message: string): void {
    const known = this.failures.find((f) => f.stepIndex === stepIndex && f.reason === reason);
    if (known) known.count++;
    else this.failures.push({ stepIndex, reason, count: 1, message });
  }
}

/**
 * `raw` from the clear text, `ruled` the same after the rules, `again` from the
 * masked text. `isShown` is the check on the text, for a value that the rules
 * left as it was or not.
 */
function maskLeaf(
  raw: unknown,
  ruled: unknown,
  again: unknown,
  log: ChangedLog,
  isShown: (value: unknown, unchanged: boolean) => boolean
): unknown {
  if (raw === null || Object.is(again, raw) || Object.is(again, ruled) || isMaskingLabel(ruled)) return ruled;
  if (isShown(ruled, Object.is(raw, ruled))) return ruled;
  log.hidden = true;
  return isMaskingLabel(again) ? again : REDACTED;
}

/** maskLeaf on every leaf of a JSON value found under `name`, null in an array. */
function maskJson(name: string | null, raw: unknown, ruled: unknown, again: unknown, log: ChangedLog): unknown {
  if (Array.isArray(raw)) {
    if (!Array.isArray(ruled)) return isMaskingLabel(ruled) ? ruled : REDACTED;
    return raw.map((item, i) => maskJson(null, item, ruled[i], Array.isArray(again) ? again[i] : undefined, log));
  }
  if (isObject(raw)) {
    if (!isObject(ruled)) return isMaskingLabel(ruled) ? ruled : REDACTED;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(raw)) {
      const itemAgain = isObject(again) ? own(again, key) : undefined;
      if (itemAgain === undefined && !log.source.shows(`${JSON.stringify(key)}:`)) log.hidden = true;
      else out[key] = maskJson(key, item, ruled[key], itemAgain, log);
    }
    return out;
  }
  // JSON can write one value in many ways (1e3, \u0031): the same characters
  // somewhere else prove nothing, so look for the value next to its name.
  return maskLeaf(raw, ruled, again, log, (value, unchanged) => {
    if (name === null) return false;
    const written = [`${JSON.stringify(name)}:${JSON.stringify(value)}`, `${JSON.stringify(name)}: ${JSON.stringify(value)}`];
    return written.some((text) => (unchanged ? log.source.shows(text) : log.source.includes(text)));
  });
}

/** `ranges` are sorted. An empty text says nothing, wherever it was. */
function isWithin(range: [number, number] | undefined, ranges: Array<[number, number]>): boolean {
  if (!range) return false;
  return range[0] === range[1] || ranges.some(([start, end]) => start <= range[0] && range[1] <= end);
}

function own(fields: object | null | undefined, key: string): any {
  return fields && Object.hasOwn(fields, key) ? (fields as Record<string, unknown>)[key] : undefined;
}

function asText(value: unknown): string {
  return value === undefined || value === null || typeof value === 'object' ? '' : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
