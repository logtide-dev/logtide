import { z } from 'zod';
import { loadYaml } from '../../utils/document-size.js';
import { stepSchema, STEP_TYPES, PARSERS } from './step-schema.js';
import type { PipelineStep } from './types.js';

export interface ParsedPipelineYaml {
  name?: string;
  description?: string;
  enabled?: boolean;
  steps: PipelineStep[];
}

/** Reads and validates the YAML of a pipeline. Throws with a message fit for the user. */
export function parsePipelineYaml(yamlText: string): ParsedPipelineYaml {
  let doc: unknown;
  try {
    doc = loadYaml(yamlText, { maxTextBytes: 256 * 1024, maxWrittenBytes: 1024 * 1024 });
  } catch (e: unknown) {
    throw new Error(`Invalid YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!doc || typeof doc !== 'object') throw new Error('YAML must be a mapping object');
  const { name, description, enabled, steps } = doc as Record<string, unknown>;
  if (!Array.isArray(steps)) throw new Error('Pipeline YAML must have a "steps" array');

  // The same schema as the create route.
  const parsed = z.array(stepSchema).safeParse(steps);
  if (!parsed.success) throw new Error(`Invalid pipeline steps: ${describe(parsed.error.issues[0], steps)}`);

  return {
    ...((typeof name === 'string' || typeof name === 'number') && name ? { name: String(name) } : {}),
    ...(typeof description === 'string' ? { description } : {}),
    ...(typeof enabled === 'boolean' ? { enabled } : {}),
    steps: parsed.data as PipelineStep[],
  };
}

/** "Step 2: pattern is required", counting from 1 like the page does. */
function describe(issue: z.core.$ZodIssue, steps: unknown[]): string {
  const [index, ...path] = issue.path;
  if (typeof index !== 'number') return issue.message;
  const step = `Step ${index + 1}`;
  const field = path.join('.');
  if (!field) return `${step}: ${issue.message}`;
  // A value outside a fixed list: name it and the list, not the validator's words for it.
  const allowed = field === 'type' ? STEP_TYPES : field === 'parser' ? PARSERS : null;
  if (allowed) {
    const value = (steps[index] as Record<string, unknown> | null)?.[field];
    const wrong = value === undefined || value === null ? 'is required' : `"${String(value).slice(0, 50)}" is not known`;
    return `${step}: ${field} ${wrong}. Use one of: ${allowed.join(', ')}.`;
  }
  const missing =
    issue.code === 'too_small' || (issue.code === 'invalid_type' && /received (undefined|null)/.test(issue.message));
  return missing ? `${step}: ${field} is required` : `${step}: ${field}: ${issue.message}`;
}
