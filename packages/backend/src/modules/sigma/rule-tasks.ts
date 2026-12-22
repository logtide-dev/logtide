/**
 * What runs in the thread that tries rules (rule-thread.ts), from the text of
 * the rule to the answer. The caller has checked who is asking; the input and
 * the answer are plain data, and a refusal is a Refused.
 */

import type { PreviewRange, SigmaRulePreviewResult, SigmaRuleSample } from '@logtide/shared';
import { sigmaExceptionsService } from './exceptions-service.js';
import { previewMappingImpact, type ImpactInput, type MappingImpact } from './logsource/impact.js';
import { MappingError } from './logsource/mapping-service.js';
import { SigmaParser } from './parser.js';
import {
  loadPreviewContexts,
  loadPreviewResolvers,
  loadPreviewTarget,
  previewRule,
  resolvePreviewProjectIds,
  type PreviewTarget,
} from './preview-service.js';
import { Refused } from './refused.js';
import {
  evaluateSamples,
  listSamples,
  maskSampleLog,
  parseSampleLog,
  RuleSampleError,
  tryStoredSamples,
  type SampleOutcome,
} from './rule-samples.js';
import { checkRuleSupport } from './support-check.js';
import type { ParsedSigmaRule } from './types.js';
import { assertYamlWithinLimit, YamlTooLargeError } from './yaml.js';

export function parseRuleText(yaml: string): ParsedSigmaRule {
  try {
    assertYamlWithinLimit(yaml);
  } catch (error) {
    if (error instanceof YamlTooLargeError) throw new Refused(400, { error: error.message });
    throw error;
  }
  const parsed = SigmaParser.parse(yaml);
  if (!parsed.rule) throw new Refused(400, { error: 'Invalid rule', errors: parsed.errors });
  return parsed.rule;
}

function assertSupported(rule: ParsedSigmaRule): ParsedSigmaRule {
  const support = checkRuleSupport(rule);
  if (support.supported) return rule;
  throw new Refused(400, {
    error: 'This rule is not supported',
    errors: support.problems.map((p) => p.message),
    problems: support.problems,
  });
}

/** A saved rule, one edited and not saved yet (`yaml` too), or one that is only a text. */
export interface PreviewTask {
  organizationId: string;
  ruleId?: string;
  yaml?: string;
  /** Of a rule that is not saved. */
  projectId?: string | null;
  range: PreviewRange;
}

async function targetOf({ organizationId, ruleId, yaml, projectId }: PreviewTask): Promise<PreviewTarget> {
  if (ruleId === undefined) return { rule: parseRuleText(yaml!), projectId: projectId ?? null, saved: false };
  const target = await loadPreviewTarget(ruleId, organizationId);
  if (!target) throw new Refused(404, { error: 'Sigma rule not found' });
  // Keep the stored id so exceptions of this rule still apply.
  return yaml === undefined ? target : { ...target, rule: { ...parseRuleText(yaml), id: ruleId } };
}

async function preview(task: PreviewTask): Promise<SigmaRulePreviewResult> {
  const { organizationId, range } = task;
  const target = await targetOf(task);
  const rule = assertSupported(target.rule);
  const [projectIds, exceptions] = await Promise.all([
    resolvePreviewProjectIds(organizationId, target.projectId, target.projectScope),
    target.saved === false
      ? new Map()
      : sigmaExceptionsService.loadActiveForRules(organizationId, [rule.id], new Date()),
  ]);
  const active = exceptions.get(rule.id) ?? [];
  return previewRule({
    organizationId,
    rule,
    projectIds,
    resolvers: await loadPreviewResolvers(organizationId, projectIds),
    ...(active.length > 0 && { contexts: await loadPreviewContexts(organizationId, projectIds) }),
    range,
    exceptions: active,
  });
}

export interface TrySamplesTask {
  organizationId: string;
  yaml: string;
  samples: { log: string | Record<string, unknown>; projectId: string | null }[];
}

/** Logs nobody saved, on a rule nobody saved. */
async function trySamples({ organizationId, yaml, samples }: TrySamplesTask): Promise<SampleOutcome[]> {
  const rule = assertSupported(parseRuleText(yaml));
  const masked = [];
  for (const { log, projectId } of samples) {
    masked.push({ projectId, log: await maskSampleLog(parseSampleLog(log), organizationId, projectId) });
  }
  return evaluateSamples(organizationId, rule, masked);
}

/** The saved samples on a text that is not saved: nothing is stored. */
async function draftSamples(task: { organizationId: string; ruleId: string; yaml: string }): Promise<SigmaRuleSample[]> {
  const { organizationId, ruleId, yaml } = task;
  const rule = assertSupported({ ...parseRuleText(yaml), id: ruleId });
  const [samples, exceptions] = await Promise.all([
    listSamples(ruleId, organizationId),
    sigmaExceptionsService.loadActiveForRules(organizationId, [ruleId], new Date()),
  ]);
  const outcomes = await evaluateSamples(organizationId, rule, samples, exceptions.get(ruleId) ?? []);
  return samples.map((sample, i) => ({
    ...sample,
    lastMatched: outcomes[i].matched,
    lastError: outcomes[i].error,
    passed: outcomes[i].matched === sample.shouldMatch,
  }));
}

const tasks = {
  preview,
  mapping: (input: ImpactInput): Promise<MappingImpact> => previewMappingImpact(input),
  trySamples,
  draftSamples,
  storedSamples: ({ organizationId, ruleId }: { organizationId: string; ruleId: string }) => tryStoredSamples(ruleId, organizationId),
};

export type RuleTaskKind = keyof typeof tasks;
export type RuleTaskInput<K extends RuleTaskKind> = Parameters<(typeof tasks)[K]>[0];
export type RuleTaskOutput<K extends RuleTaskKind> = Awaited<ReturnType<(typeof tasks)[K]>>;

export async function runRuleTask(kind: RuleTaskKind, input: unknown): Promise<unknown> {
  try {
    return await (tasks[kind] as (input: unknown) => Promise<unknown>)(input);
  } catch (error) {
    if (error instanceof RuleSampleError || error instanceof MappingError) throw new Refused(error.statusCode, { error: error.message });
    throw error;
  }
}
