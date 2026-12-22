import type { PipelineStep } from '$lib/api/log-pipeline';

/** Short name of a step for results: "nginx parser", "geoip", "grok". */
export function stepLabel(step: PipelineStep): string {
  return step.type === 'parser' ? `${step.parser ?? 'nginx'} parser` : step.type;
}
