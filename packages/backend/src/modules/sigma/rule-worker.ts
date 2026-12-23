/** The thread behind rule-thread.ts: one task at a time, with a few database connections of its own. */

import { parentPort } from 'node:worker_threads';
import type { RuleTaskAnswer, RuleTaskRequest } from './rule-thread.js';

// What the modules print when they start was already printed by the process.
console.log = () => {};

const [{ Refused }, { runRuleTask }, { reservoirReady }, { closeDatabase }] = await Promise.all([
  import('./refused.js'),
  import('./rule-tasks.js'),
  import('../../database/reservoir.js'),
  import('../../database/connection.js'),
]);
await reservoirReady;

const answer = (message: RuleTaskAnswer) => parentPort!.postMessage(message);

parentPort!.on('message', async (request: RuleTaskRequest) => {
  if (request === 'end') {
    await closeDatabase().catch(() => {});
    process.exit(0);
  }
  try {
    answer({ result: await runRuleTask(request.kind, request.input) });
  } catch (error) {
    if (error instanceof Refused) answer({ refused: { status: error.status, body: error.body } });
    else {
      console.error('[Sigma] Could not try a rule:', error);
      answer({ error: error instanceof Error ? error.message : 'Could not try the rule' });
    }
  }
});
