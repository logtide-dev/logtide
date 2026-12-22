/** Asks the API for what the next steps are made of. One that fails leaves out its own steps only. */

import type { CoverageResponse } from '@logtide/shared';
import { detectionPacksAPI } from '$lib/api/detection-packs';
import { sigmaAPI } from '$lib/api/sigma';
import { sigmaTuningAPI, type LogsourceTarget } from '$lib/api/sigma-tuning';
import { getSigmaHQForTechnique } from '$lib/api/siem';
import { arrivingFolders, gaps, type StepFacts } from './coverage-steps';

export interface LoadedFacts {
  facts: StepFacts;
  /** Something could not be asked: there may be more steps. */
  partial: boolean;
}

export async function loadStepFacts(
  coverage: CoverageResponse,
  scope: { organizationId: string; projectId?: string; canManage: boolean },
): Promise<LoadedFacts> {
  const { organizationId, projectId, canManage } = scope;
  let partial = false;
  const ask = async <T>(work: () => Promise<T>, otherwise: T): Promise<T> => {
    try {
      return await work();
    } catch {
      partial = true;
      return otherwise;
    }
  };

  const waits = coverage.rules.some((r) => r.readiness === 'no_logs' && (r.state === 'production' || r.state === 'test'));
  const [packs, reading, waiting, suggestions, mappings] = await Promise.all([
    ask(async () => (await detectionPacksAPI.listPacks(organizationId)).packs, []),
    ask(async () => (await sigmaAPI.listRules({ organizationId, projectId, readiness: ['can_match', 'missing_fields'] })).rules, []),
    waits
      ? ask(async () => (await sigmaAPI.listRules({ organizationId, projectId, readiness: ['no_logs'], state: ['production', 'test'] })).rules, [])
      : [],
    // Only owners and admins may ask for them.
    canManage ? ask(async () => {
      const found = await sigmaTuningAPI.suggestions(organizationId, projectId);
      if (found.complete === false) partial = true;
      return found.suggestions;
    }, []) : [],
    ask(async () => (await sigmaTuningAPI.listMappings(organizationId)).mappings, []),
  ]);

  const arriving: LogsourceTarget[] = [
    ...reading.map((r) => r.logsource as LogsourceTarget),
    // Confirmed by a person: that service sends these logs.
    ...mappings.filter((m) => !projectId || !m.projectId || m.projectId === projectId),
  ];
  const facts: StepFacts = {
    packs,
    arriving,
    suggestions,
    logsources: new Map<string, LogsourceTarget>(waiting.map((r): [string, LogsourceTarget] => [r.id, r.logsource as LogsourceTarget])),
    sigmahq: [],
  };

  const gap = gaps(coverage.techniques)[0];
  const folders = gap ? arrivingFolders(arriving) : [];
  // A server without the SigmaHQ package knows the rules but cannot add them.
  if (folders.length && (await ask(async () => (await getSigmaHQForTechnique(organizationId, gap.id)).importable, false))) {
    facts.sigmahq = await Promise.all(
      folders.map(async (f) => ({ ...f, rules: await ask(async () => (await sigmaAPI.getRulesForCategory(f.folder, true)).rules, []) })),
    );
  }
  return { facts, partial };
}
