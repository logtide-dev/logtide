import { MaskedText, REDACTED, isMaskingLabel } from '../pii-masking/masked-text.js';
import { piiMaskingService } from '../pii-masking/service.js';
import { buildHitField, hitHostField } from './steps/geoip.js';
import type { BatchLogResult, ExtractedFields, GeoIpStep, LogForPipeline, PipelineStep } from './types.js';

export interface MaskExtractedInput {
  /** The log as the pipeline read it. Masking works in place, so this must be a copy made before it. */
  raw: LogForPipeline;
  /** The same log after masking, without the extracted fields. */
  masked: { message: string; metadata: Record<string, unknown> | null };
  result: BatchLogResult;
  /** The steps `result` was produced with. */
  steps: PipelineStep[];
  organizationId: string;
  projectId: string;
}

/**
 * Masks the fields a pipeline extracted from a log in clear. Returns new
 * fields, `result` is left as it is. Throws when masking fails: the caller
 * must then drop the fields and keep the log.
 *
 * The normal rules are not enough. `password=\S+` hides the value in the
 * message but not in a field `pwd` that holds the value alone, so every value
 * is also checked against the texts it was read from: when masking changed one
 * of them, the value stays only if that text still shows it.
 */
export async function maskExtracted(input: MaskExtractedInput): Promise<ExtractedFields> {
  const { result, organizationId, projectId } = input;
  if (Object.keys(result.merged).length === 0) return {};
  if (!(await piiMaskingService.hasActiveRules(organizationId, projectId))) return { ...result.merged };
  const byRules = await piiMaskingService.maskFields(result.merged, organizationId, projectId);
  return new FieldMasker(input, byRules).run();
}

class FieldMasker {
  private readonly out: ExtractedFields = {};
  private readonly texts = new Map<string, MaskedText>();

  constructor(
    private readonly input: MaskExtractedInput,
    /** Every field after the rules on names and contents. */
    private readonly byRules: Record<string, unknown>
  ) {}

  async run(): Promise<ExtractedFields> {
    const { merged, origins } = this.input.result;
    // A field is checked against the ones it was read from: those come first.
    const keys = Object.keys(merged).sort((a, b) => origins[a].stepIndex - origins[b].stepIndex);

    for (const key of keys) {
      const step = this.input.steps[origins[key].stepIndex];
      if (step.type === 'geoip') {
        await this.maskGeoField(key, step);
        continue;
      }
      const sources = this.sourcesOf(key).filter((text) => text.changed);
      // These two read the names of the fields from the text too: look for them
      // as they are written there, a bare `n` would be found in any word.
      if (step.type === 'parser') {
        if (step.parser === 'json' && !isShown(JSON.stringify(key), sources)) continue;
        if (step.parser === 'logfmt' && !isShown(`${key}=`, sources)) continue;
      }
      this.out[key] = maskValue(merged[key], this.byRules[key], sources);
    }
    return this.out;
  }

  /**
   * The place stays even when the address is masked (owner's decision), so
   * geoip fields only go through the rules. What could give a hidden value
   * back is taken from the masked fields: the address and the hit.
   */
  private async maskGeoField(key: string, step: GeoIpStep): Promise<void> {
    const { merged, origins, steps: stepResults } = this.input.result;
    const { stepIndex } = origins[key];
    const value = this.byRules[key];

    if (step.hit && key === `${step.target}_hit`) {
      const labelKey = `${step.target}_label`;
      const label =
        origins[labelKey]?.stepIndex === stepIndex ? this.out[labelKey] : stepResults[stepIndex].extracted[labelKey];
      const names = [hitHostField(step.hit), ...(step.hit.roleField ? [step.hit.roleField] : [])];
      const masked = Object.fromEntries(names.map((name) => [name, this.maskedInput(name, stepIndex)]));
      const hit = buildHitField(step.hit, String(label), masked);
      if (hit === null) return;
      const { organizationId, projectId } = this.input;
      this.out[key] = (await piiMaskingService.maskFields({ [key]: hit }, organizationId, projectId))[key];
      return;
    }

    if (key === step.target && isObject(value)) {
      const address = (merged[key] as Record<string, unknown>).ip;
      const source = this.maskedInput(step.field, stepIndex);
      const redactedByName = isMaskingLabel(value.ip) && value.ip.startsWith('[REDACTED');
      this.out[key] = source === address || redactedByName ? value : { ...value, ip: source ?? REDACTED };
      return;
    }

    this.out[key] = value;
  }

  /** What a step read under `key`, after masking. */
  private maskedInput(key: string, stepIndex: number): unknown {
    const { origins } = this.input.result;
    if (Object.hasOwn(origins, key) && origins[key].stepIndex < stepIndex) return own(this.out, key);
    return own(this.input.masked.metadata, key);
  }

  /** Every text a field was read from, back to the message or to a received key. */
  private sourcesOf(key: string): MaskedText[] {
    const { origins } = this.input.result;
    const texts: MaskedText[] = [];
    let origin = origins[key];
    for (;;) {
      texts.push(this.text(origin.from, origin.source));
      if (origin.from !== 'extracted') return texts;
      origin = origins[origin.source];
      // A place is not written in the address it was looked up from.
      if (this.input.steps[origin.stepIndex].type === 'geoip') return texts;
    }
  }

  private text(from: 'message' | 'metadata' | 'extracted', key: string): MaskedText {
    const id = `${from}:${key}`;
    let text = this.texts.get(id);
    if (!text) {
      const { raw, masked, result } = this.input;
      if (from === 'message') text = new MaskedText(raw.message, masked.message);
      else if (from === 'metadata') text = new MaskedText(asText(own(raw.metadata, key)), asText(own(masked.metadata, key)));
      else text = new MaskedText(asText(own(result.merged, key)), asText(own(this.out, key)));
      this.texts.set(id, text);
    }
    return text;
  }
}

/** Checks each leaf of `raw`; `masked` is the same value after the rules. */
function maskValue(raw: unknown, masked: unknown, sources: MaskedText[]): unknown {
  if (sources.length === 0 || raw === null) return masked;

  if (Array.isArray(raw)) {
    if (!Array.isArray(masked)) return isMaskingLabel(masked) ? masked : REDACTED;
    return raw.map((item, i) => maskValue(item, masked[i], sources));
  }
  if (isObject(raw)) {
    if (!isObject(masked)) return isMaskingLabel(masked) ? masked : REDACTED;
    // Only the JSON parser gives objects.
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(raw)) {
      if (key === '__proto__' || !isShown(JSON.stringify(key), sources)) continue;
      out[key] = maskValue(item, masked[key], sources);
    }
    return out;
  }

  if (masked === raw) return isShown(String(raw), sources) ? masked : REDACTED;
  if (isMaskingLabel(masked)) return masked;
  const text = String(masked);
  return sources.every((s) => s.includes(text) || s.includes(escaped(text))) ? masked : REDACTED;
}

function isShown(value: string, sources: MaskedText[]): boolean {
  return sources.every((s) => s.shows(value) || (escaped(value) !== value && s.shows(escaped(value))));
}

/** The value as a JSON message writes it: a line break or a quote is not there as such. */
function escaped(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

function own(fields: Record<string, unknown> | null | undefined, key: string): unknown {
  return fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
}

function asText(value: unknown): string {
  return value === undefined || value === null || typeof value === 'object' ? '' : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
