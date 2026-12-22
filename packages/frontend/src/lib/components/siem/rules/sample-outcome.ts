import type { SigmaRuleSample } from '@logtide/shared';

export interface SampleOutcomeText {
  kind: 'expected' | 'unexpected' | 'error' | 'not_tried';
  text: string;
  detail: string | null;
}

/** How the last try of a sample log went. */
export function sampleOutcome(sample: SigmaRuleSample): SampleOutcomeText {
  // The server says so when the samples before this one used the time up.
  const outOfTime = sample.lastError?.startsWith('Not tried') ?? false;
  if (sample.passed === null || outOfTime) {
    // Not a failure: there was no time, and the server comes back to it.
    const detail = outOfTime ? sample.lastError : 'There was no time for it. It is tried later by itself.';
    return { kind: 'not_tried', text: 'Not tried yet', detail };
  }
  if (sample.passed) {
    return { kind: 'expected', text: `As expected: ${sample.lastMatched ? 'matched' : 'no match'}`, detail: null };
  }
  if (sample.lastMatched === null) {
    return { kind: 'error', text: 'Could not be evaluated', detail: sample.lastError };
  }
  return { kind: 'unexpected', text: `Unexpected: ${sample.lastMatched ? 'matched' : 'no match'}`, detail: null };
}
