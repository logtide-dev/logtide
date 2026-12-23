import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const { queued } = vi.hoisted(() => ({ queued: [] as Array<{ queue: string; data: any }> }));
vi.mock('../../../queue/connection.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createQueue: (queue: string) => ({
    add: async (_name: string, data: unknown) => {
      queued.push({ queue, data: structuredClone(data) });
      return {};
    },
  }),
}));

import { db } from '../../../database/index.js';
import { reservoirReady } from '../../../database/reservoir.js';
import { ingestionService } from '../../../modules/ingestion/service.js';
import { pipelineService } from '../../../modules/log-pipeline/service.js';
import { parsePipelineYaml } from '../../../modules/log-pipeline/yaml.js';
import { SigmaService } from '../../../modules/sigma/service.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { createTestContext } from '../../helpers/factories.js';

const yaml = readFileSync(new URL('../../../../../../integrations/osquery/pipeline.yaml', import.meta.url), 'utf8');

// Lines written by osqueryd 5.24.1 with the queries of integrations/osquery
const result = (counter: number, action: string, username: string, uid: string, shell: string) =>
  `{"name":"users","hostIdentifier":"42c5c2ed490b","calendarTime":"Tue Dec 22 18:53:40 2026 UTC","unixTime":1797965620,"epoch":0,"counter":${counter},"numerics":false,"columns":{"directory":"/home/${username}","gid":"${uid}","shell":"${shell}","uid":"${uid}","username":"${username}"},"action":"${action}"}`;
const EXISTING = result(0, 'added', 'root', '0', '/bin/bash');
const NEW_ACCOUNT = result(1, 'added', 'intruder', '1000', '/bin/sh');
const REMOVED = result(2, 'removed', 'intruder', '1000', '/bin/sh');

// The rule of the guide, and the one that leaves out the first run of a query
const rule = (title: string, firstRun: boolean) => `title: ${title}
logsource:
  service: osquery
detection:
  selection:
    name: users
    action: added
${firstRun ? '  first_run:\n    counter: 0\n  condition: selection and not first_run' : '  condition: selection'}
level: medium
`;

describe('osquery results with the shipped pipeline', () => {
  beforeAll(async () => {
    await reservoirReady;
  });

  it('are read into fields and fire the rule for a new account', async () => {
    const { organization, project } = await createTestContext();
    const organizationId = organization.id;
    const projectId = project.id;
    const { steps } = parsePipelineYaml(yaml);
    await pipelineService.create({ organizationId, projectId, name: 'osquery', steps });
    for (const text of [rule('every added user', false), rule('new user', true)]) {
      const imported = await new SigmaService().importSigmaRule({ yaml: text, organizationId, projectId });
      expect(imported.errors).toEqual([]);
    }

    const logs = [EXISTING, NEW_ACCOUNT, REMOVED].map((message) => ({
      time: new Date(),
      service: 'osquery',
      level: 'info' as const,
      message,
    }));
    await ingestionService.ingestLogs(logs, projectId);
    await vi.waitFor(() => expect(queued.filter((q) => q.queue === 'sigma-detection')).toHaveLength(1));
    await processSigmaDetection({ data: queued.find((q) => q.queue === 'sigma-detection')!.data });

    const stored = await db.selectFrom('logs').select(['id', 'message', 'metadata']).where('project_id', '=', projectId).execute();
    const byMessage = new Map(stored.map((row) => [row.id, row.message]));
    expect(stored.find((row) => row.message === NEW_ACCOUNT)?.metadata).toMatchObject({
      name: 'users',
      action: 'added',
      counter: 1,
      columns: { username: 'intruder', uid: '1000' },
    });

    const detections = await db
      .selectFrom('detection_events')
      .select(['log_id', 'rule_title'])
      .where('organization_id', '=', organizationId)
      .execute();
    const fired = (title: string) =>
      detections.filter((d) => d.rule_title === title).map((d) => byMessage.get(d.log_id!)).sort();
    expect(fired('every added user')).toEqual([EXISTING, NEW_ACCOUNT].sort());
    expect(fired('new user')).toEqual([NEW_ACCOUNT]);
  });
});
