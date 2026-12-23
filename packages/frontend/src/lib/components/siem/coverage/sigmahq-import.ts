import { sigmaAPI, type SyncSigmaParams } from '$lib/api/sigma';

const n = (value: number) => value.toLocaleString('en-US');

export interface ImportOutcome {
  /** How to say it, and which toast it deserves. */
  text: string;
  tone: 'success' | 'warning' | 'error';
  /** Some were added switched off, because of the limit of the plan. */
  limited: boolean;
}

/** Adds SigmaHQ rules by their path. They start in test and notify nobody. */
export async function importIntoTest(organizationId: string, paths: string[]): Promise<ImportOutcome> {
  const request: SyncSigmaParams & { initialState: 'test' } = {
    organizationId,
    selection: { rules: paths },
    autoCreateAlerts: false,
    initialState: 'test',
  };
  const result = await sigmaAPI.syncFromSigmaHQ(request);
  // The server warns once for each rule it had to add switched off.
  const off = result.warnings.filter((w) => w.includes('Added switched off')).length;
  const rules = `${n(result.imported)} ${result.imported === 1 ? 'rule' : 'rules'}`;
  const done = off
    ? `${rules} imported, ${n(off)} of them switched off: the plan's limit of active rules was reached`
    : `${rules} imported into Test`;
  if (result.failed > 0 || !result.success) return { text: `${done}, ${n(result.failed)} failed`, tone: 'error', limited: off > 0 };
  return { text: done, tone: off ? 'warning' : 'success', limited: off > 0 };
}
