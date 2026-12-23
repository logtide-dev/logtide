import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../database/index.js';
import { MaintenanceService } from '../../modules/maintenances/service.js';
import { MonitorService } from '../../modules/monitoring/service.js';
import { StatusIncidentService } from '../../modules/status-incidents/service.js';
import { createTestLog, truncateAllTables } from '../helpers/index.js';
import { createIsolatedTenants, type IsolatedTenants } from './helpers.js';

const monitors = new MonitorService(db);
const maintenances = new MaintenanceService();
const incidents = new StatusIncidentService();
const HOUR = 3_600_000;

let t: IsolatedTenants;
let own: string;
let other: string;

beforeEach(async () => {
  await truncateAllTables();
  t = await createIsolatedTenants();
  own = t.orgA.projects[0].id;
  other = t.orgB.projects[0].id;
});

const page = async (projectId: string) => (await monitors.getPublicStatus('', projectId))!;

describe('the project of these rows is one of their organization', () => {
  it('for the checks of a monitor', async () => {
    const watch = (projectId: string) =>
      monitors.createMonitor({ organizationId: t.orgA.id, projectId, name: 'Shop', type: 'log_heartbeat', target: 'shop' } as never);
    const [mine, elsewhere] = [await watch(own), await watch(other)];
    for (const projectId of [own, other]) await createTestLog({ projectId, service: 'shop', time: new Date() });
    await monitors.runAllDueChecks();
    const checked = await db.selectFrom('monitor_results').select(['monitor_id', 'status']).execute();
    expect(checked).toEqual([{ monitor_id: mine.id, status: 'up' }]);
    const status = await db.selectFrom('monitor_status').select('last_checked_at').where('monitor_id', '=', elsewhere.id).executeTakeFirst();
    expect(status?.last_checked_at ?? null).toBeNull();
  });

  it('for the status updates of a public page', async () => {
    const write = async (title: string, organizationId: string, status: 'investigating' | 'resolved') => {
      const { id } = await incidents.create({ organizationId, projectId: other, title, createdBy: t.orgB.ownerUserId } as never);
      if (status === 'resolved') {
        await db.updateTable('status_incidents').set({ status, resolved_at: new Date() }).where('id', '=', id).execute();
      }
    };
    for (const status of ['investigating', 'resolved'] as const) {
      await write(`A ${status}`, t.orgA.id, status);
      await write(`B ${status}`, t.orgB.id, status);
    }
    const shown = JSON.stringify(await page(other));
    expect([shown.includes('B investigating'), shown.includes('B resolved')]).toEqual([true, true]);
    expect([shown.includes('A investigating'), shown.includes('A resolved')]).toEqual([false, false]);
  });

  it('for the maintenances of a public page and the checks they pause', async () => {
    const plan = (title: string, organizationId: string, from: number) =>
      maintenances.create({
        organizationId, projectId: other, title, autoUpdateStatus: true, createdBy: t.orgB.ownerUserId,
        scheduledStart: new Date(Date.now() + from), scheduledEnd: new Date(Date.now() + from + 2 * HOUR),
      });
    await plan('A running', t.orgA.id, -HOUR);
    await plan('A planned', t.orgA.id, HOUR);
    await maintenances.processMaintenanceTransitions();
    expect((await maintenances.getPausedScope()).projectIds.size).toBe(0);

    await plan('B running', t.orgB.id, -HOUR);
    await plan('B planned', t.orgB.id, HOUR);
    await maintenances.processMaintenanceTransitions();
    expect([...(await maintenances.getPausedScope()).projectIds]).toEqual([other]);

    const shown = JSON.stringify(await page(other));
    expect([shown.includes('B running'), shown.includes('B planned')]).toEqual([true, true]);
    expect([shown.includes('A running'), shown.includes('A planned')]).toEqual([false, false]);
  });
});
