import { test, expect, TestApiClient, registerUser, generateTestEmail, generateTestName, TEST_FRONTEND_URL, TEST_API_URL } from './fixtures/auth';
import { openAsUser } from './helpers/siem';

// Span alerts and trace sampling journeys. Every describe block owns a project,
// so a sampling rate set in one never changes the data of another.

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

function randomHex(length: number): string {
  let s = '';
  while (s.length < length) s += Math.random().toString(16).slice(2);
  return s.slice(0, length);
}

type SeedSpan = { traceId: string; spanId: string; name: string; durationMs: number; kind?: number };

async function ingestSpans(apiKey: string, service: string, spans: SeedSpan[]) {
  const now = BigInt(Date.now()) * 1_000_000n;
  const body = {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [
          {
            spans: spans.map((s, i) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              name: s.name,
              kind: s.kind ?? 2,
              // Two to thirteen minutes in the past: inside the evaluated windows and the preview range.
              startTimeUnixNano: String(now - BigInt(120_000 + (i % 12) * 60_000) * 1_000_000n),
              endTimeUnixNano: String(now - BigInt(120_000 + (i % 12) * 60_000) * 1_000_000n + BigInt(s.durationMs) * 1_000_000n),
              status: { code: 1 },
            })),
          },
        ],
      },
    ],
  };
  const res = await fetch(`${TEST_API_URL}/v1/otlp/traces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`OTLP traces ingest failed: ${res.status} ${await res.text()}`);
}

async function api<T = any>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${TEST_API_URL}/api/v1${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

async function setup(label: string) {
  const email = generateTestEmail();
  const { token } = await registerUser(generateTestName(label), email, 'tidal-Orbit-Granite-57');
  const client = new TestApiClient(token);
  const organizationId = (await client.createOrganization(`${label} Org ${uniq()}`)).organization.id;
  const projectId = (await client.createProject(organizationId, `${label} Project ${uniq()}`)).project.id;
  const apiKey = (await client.createApiKey(projectId, `${label} Key`)).apiKey;
  return { email, token, client, organizationId, projectId, apiKey };
}

async function spanRules(token: string, organizationId: string, projectId: string) {
  const res = await api<{ alertRules: any[] }>(token, `/alerts?organizationId=${organizationId}&projectId=${projectId}`);
  return res.alertRules.filter((r) => r.alertType === 'span');
}

test.describe('Span alerts journey', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  const service = `shop-${uniq()}`;
  const operation = 'POST /checkout';
  const traceId = randomHex(32);

  test.beforeAll(async () => {
    ctx = await setup('SpanAlert');
    const spans: SeedSpan[] = [];
    for (let i = 0; i < 30; i++) {
      spans.push({ traceId: i === 0 ? traceId : randomHex(32), spanId: randomHex(16), name: operation, durationMs: 800 + i });
    }
    await ingestSpans(ctx.apiKey, service, spans);
    await new Promise((r) => setTimeout(r, 2500));
  });

  test.beforeEach(async ({ page }) => {
    await openAsUser(page, ctx.token, ctx.organizationId, ctx.email);
  });

  test('1. Analyze: Create alert seeds the filters, draws the preview and lists the rule', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/analyze?project=${ctx.projectId}&gb=service&service=${service}&measure=p95`);
    await expect(page.getByRole('region', { name: 'Analysis' })).toBeVisible({ timeout: 30000 });

    await page.getByRole('button', { name: 'Create alert' }).click();
    const dialog = page.getByTestId('span-alert-dialog');
    await expect(dialog).toBeVisible();

    // Seeded from the Analyze view: the service filter, the measure and the group by
    await expect(dialog.getByTestId('span-service-chip')).toHaveText(new RegExp(service));
    await expect(dialog.locator('#span-alert-measure')).toContainText(/p95/i);
    await expect(dialog.getByTestId('span-group-by')).toContainText(/service/i);

    // The preview is drawn: a summary with a count and a chart, not the empty or incomplete overlay
    await expect(dialog.getByTestId('span-preview-summary')).toContainText(/Would have fired \d+ times? in the last \d+ hours/, { timeout: 20000 });
    await expect(dialog.getByTestId('span-preview-box')).not.toContainText('appears once the rule is complete');
    const chart = dialog.getByTestId('span-preview-chart');
    await chart.scrollIntoViewIfNeeded();
    await expect(chart.locator('canvas, svg').first()).toBeVisible();
    await expect(dialog.getByTestId('span-preview-box')).not.toContainText('No spans in this window');

    const name = `Slow checkout ${uniq()}`;
    await dialog.locator('#span-alert-name').fill(name);
    await dialog.locator('#span-alert-threshold').fill('500');
    await dialog.getByRole('button', { name: 'Create alert' }).click();
    await expect(dialog).toBeHidden({ timeout: 15000 });

    // Stored with the seeded filters
    const rules = await spanRules(ctx.token, ctx.organizationId, ctx.projectId);
    const rule = rules.find((r) => r.name === name);
    expect(rule).toBeDefined();
    expect(rule.spanConfig.measure).toBe('p95Ms');
    expect(rule.spanConfig.threshold).toBe(500);
    expect(rule.spanConfig.filters.service).toEqual([service]);
    expect(rule.spanConfig.groupBy).toEqual(['service']);

    // Listed in Alerts with the Span badge and its summary
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/alerts?project=${ctx.projectId}`);
    const row = page.getByRole('row').filter({ hasText: name });
    await expect(row).toHaveCount(1, { timeout: 20000 });
    await expect(row.getByTestId('span-badge')).toHaveText('Span');
    await expect(row.getByTestId('span-summary')).toContainText(/500/);
    await expect(row.getByTestId('span-summary')).toContainText(/grouped by/);
  });

  test('2. Operations row: Create alert seeds the operation and saves a rule', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/operations?project=${ctx.projectId}`);
    const rowButton = page.getByRole('button', { name: `Actions for ${operation}` }).first();
    await expect(rowButton).toBeAttached({ timeout: 30000 });
    await rowButton.click();
    await page.getByRole('menuitem', { name: 'Create alert' }).click();

    const dialog = page.getByTestId('span-alert-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#span-alert-operation')).toHaveValue(operation);
    await expect(dialog.getByTestId('span-service-chip')).toHaveText(new RegExp(service));

    const name = `Operation alert ${uniq()}`;
    await dialog.locator('#span-alert-name').fill(name);
    await dialog.getByRole('button', { name: 'Create alert' }).click();
    await expect(dialog).toBeHidden({ timeout: 15000 });
    await expect(page.getByText('Span alert created')).toBeVisible();

    const rule = (await spanRules(ctx.token, ctx.organizationId, ctx.projectId)).find((r) => r.name === name);
    expect(rule).toBeDefined();
    expect(rule.spanConfig.filters.operation).toBe(operation);
    expect(rule.spanConfig.filters.service).toEqual([service]);
  });

  test('3. Trace header: Create alert seeds the root service and operation', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/${traceId}?project=${ctx.projectId}`);
    const header = page.getByTestId('trace-header');
    await expect(header).toBeVisible({ timeout: 30000 });
    await header.getByRole('button', { name: 'Create alert' }).click();

    const dialog = page.getByTestId('span-alert-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#span-alert-operation')).toHaveValue(operation);
    await expect(dialog.getByTestId('span-service-chip')).toHaveText(new RegExp(service));

    const name = `Trace alert ${uniq()}`;
    await dialog.locator('#span-alert-name').fill(name);
    await dialog.getByRole('button', { name: 'Create alert' }).click();
    await expect(dialog).toBeHidden({ timeout: 15000 });

    const rule = (await spanRules(ctx.token, ctx.organizationId, ctx.projectId)).find((r) => r.name === name);
    expect(rule).toBeDefined();
    expect(rule.spanConfig.filters.operation).toBe(operation);
  });

  test('4. A span rule can be edited and the change is listed', async ({ page }) => {
    const name = `Editable ${uniq()}`;
    const created = await api<{ alertRule: any }>(ctx.token, '/alerts', {
      method: 'POST',
      body: JSON.stringify({
        organizationId: ctx.organizationId,
        name,
        alertType: 'span',
        projectId: ctx.projectId,
        spanConfig: {
          measure: 'p95Ms',
          filters: { service: [service] },
          groupBy: [],
          condition: 'above',
          threshold: 700,
          window: '5m',
          forEvaluations: 2,
          severity: 'medium',
          minSpans: 10,
        },
        channelIds: [],
      }),
    });
    expect(created.alertRule.spanConfig.threshold).toBe(700);

    await page.goto(`${TEST_FRONTEND_URL}/dashboard/alerts?project=${ctx.projectId}`);
    const row = page.getByRole('row').filter({ hasText: name });
    await expect(row.getByTestId('span-summary')).toContainText('700', { timeout: 20000 });
    await row.getByRole('button', { name: `Actions for ${name}` }).click();
    await page.getByRole('menuitem', { name: 'Edit' }).click();

    const dialog = page.getByTestId('span-alert-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('heading', { name: 'Edit span alert' })).toBeVisible();
    await expect(dialog.locator('#span-alert-threshold')).toHaveValue('700');
    await dialog.locator('#span-alert-threshold').fill('1200');
    await dialog.getByRole('button', { name: 'Save changes' }).click();
    await expect(dialog).toBeHidden({ timeout: 15000 });

    await expect(row.getByTestId('span-summary')).toContainText('1,200', { timeout: 15000 });
    const stored = (await spanRules(ctx.token, ctx.organizationId, ctx.projectId)).find((r) => r.name === name);
    expect(stored.spanConfig.threshold).toBe(1200);
    expect(stored.spanConfig.filters.service).toEqual([service]);
    expect(stored.spanConfig.window).toBe('5m');
  });
});

test.describe('Trace sampling journey', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  const service = `sampled-${uniq()}`;

  test.beforeAll(async () => {
    ctx = await setup('Sampling');
  });

  test.beforeEach(async ({ page }) => {
    await openAsUser(page, ctx.token, ctx.organizationId, ctx.email);
  });

  test('1. Lowering the rate asks for confirmation, persists, and Analyze marks estimated counts', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/projects/${ctx.projectId}/settings#sampling`);
    const section = page.getByTestId('project-trace-sampling');
    await expect(section).toBeVisible({ timeout: 30000 });
    const input = section.locator('#trace-sample-rate');
    await expect(input).toHaveValue('100');

    // An invalid value is refused inline and nothing is sent
    await input.fill('abc');
    await expect(section.getByTestId('sampling-error')).toBeVisible();
    await expect(section.getByRole('button', { name: 'Save' })).toBeDisabled();

    // Lowering opens the confirmation; cancelling keeps the stored rate
    await input.fill('10');
    await section.getByRole('button', { name: 'Save' }).click();
    const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'Lower the sampling rate?' });
    await expect(confirm).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    expect((await api(ctx.token, `/projects/${ctx.projectId}/trace-sampling`)).rate).toBe(100);

    await section.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('button', { name: 'Lower the rate' }).click();
    await expect.poll(async () => (await api(ctx.token, `/projects/${ctx.projectId}/trace-sampling`)).rate, { timeout: 15000 }).toBe(10);

    // The value persists after a reload
    await page.reload();
    await expect(page.locator('#trace-sample-rate')).toHaveValue('10', { timeout: 30000 });

    // Send 200 single span traces, then check what was kept
    await new Promise((r) => setTimeout(r, 1500));
    for (let b = 0; b < 4; b++) {
      const spans: SeedSpan[] = [];
      for (let i = 0; i < 50; i++) spans.push({ traceId: randomHex(32), spanId: randomHex(16), name: 'GET /sampled', durationMs: 100 + i });
      await ingestSpans(ctx.apiKey, service, spans);
    }
    await new Promise((r) => setTimeout(r, 2500));

    const from = new Date(Date.now() - 3600_000).toISOString();
    const to = new Date(Date.now() + 60_000).toISOString();
    const traces = await api<{ traces: any[]; total: number }>(
      ctx.token,
      `/traces?projectId=${ctx.projectId}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=200`
    );
    const stored = traces.total ?? traces.traces.length;
    expect(stored).toBeGreaterThanOrEqual(10);
    expect(stored).toBeLessThanOrEqual(90);

    // Analyze shows ten spans for each one kept, marked with ~
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/analyze?project=${ctx.projectId}&viz=table&gb=service`);
    const row = page.getByRole('row').filter({ hasText: service });
    await expect(row).toBeVisible({ timeout: 30000 });
    const text = await row.innerText();
    const match = text.match(/~\s?([\d,]+)/);
    expect(match, `no estimated count in: ${text}`).not.toBeNull();
    const estimate = Number(match![1].replace(/,/g, ''));
    // Which traces are kept is chance, what each one stands for is not.
    expect(estimate).toBe(stored * 10);
    await expect(page.getByTestId('estimated-hint')).toBeVisible();
  });
});
