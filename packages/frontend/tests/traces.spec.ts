import { test, expect, TestApiClient, registerUser, setAuthState, generateTestEmail, generateTestName, TEST_FRONTEND_URL, TEST_API_URL } from './fixtures/auth';
import { createTracedLogs, wait } from './helpers/factories';

/**
 * Generate a random lowercase hex string (OTLP trace/span ids).
 */
function randomHex(length: number): string {
  let s = '';
  while (s.length < length) {
    s += Math.random().toString(16).slice(2);
  }
  return s.slice(0, length);
}

/**
 * Ingest spans via the OTLP traces endpoint (JSON encoding).
 */
async function ingestOtlpSpans(apiKey: string, resourceSpans: unknown[]) {
  const response = await fetch(`${TEST_API_URL}/v1/otlp/traces`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey,
    },
    body: JSON.stringify({ resourceSpans }),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({ error: 'OTLP traces ingest failed' }));
    throw new Error(errorData.error || `OTLP traces ingest failed: ${response.status}`);
  }

  return response.json();
}

test.describe('Traces Journey', () => {
  let apiClient: TestApiClient;
  let userToken: string;
  let projectId: string;
  let apiKey: string;
  let organizationId: string;

  // Trace A: checkout flow, 3 spans across 2 services, no errors
  const checkoutTraceId = randomHex(32);
  const rootSpanId = randomHex(16);
  const chargeSpanId = randomHex(16);
  const dbSpanId = randomHex(16);

  // Trace B: single-span inventory trace (different root service)
  const inventoryTraceId = randomHex(32);
  const inventorySpanId = randomHex(16);

  test.beforeAll(async () => {
    // Create test user and setup
    const email = generateTestEmail();
    const { token } = await registerUser(generateTestName('Traces'), email, 'tidal-Orbit-Granite-57');
    userToken = token;
    apiClient = new TestApiClient(token);

    // Create organization
    const orgResult = await apiClient.createOrganization(`Traces Test Org ${Date.now()}`);
    organizationId = orgResult.organization.id;

    // Create project
    const projectResult = await apiClient.createProject(organizationId, `Traces Test Project ${Date.now()}`);
    projectId = projectResult.project.id;

    // Create API key
    const apiKeyResult = await apiClient.createApiKey(projectId, 'Traces Test Key');
    apiKey = apiKeyResult.apiKey;

    // Seed spans via OTLP traces endpoint.
    // Times are in unix nanoseconds; trace A spans: root 0-200ms,
    // charge-card 20-150ms (child of root), db-query 30-100ms (child of charge-card).
    const baseNs = BigInt(Date.now()) * 1_000_000n; // BigInt: nanoseconds exceed Number precision
    const ms = 1_000_000n;

    await ingestOtlpSpans(apiKey, [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'checkout-service' } }],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: checkoutTraceId,
                spanId: rootSpanId,
                name: 'POST /checkout',
                kind: 2, // SERVER
                startTimeUnixNano: String(baseNs),
                endTimeUnixNano: String(baseNs + 200n * ms),
                status: { code: 1 }, // OK
              },
            ],
          },
        ],
      },
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'payment-service' } }],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: checkoutTraceId,
                spanId: chargeSpanId,
                parentSpanId: rootSpanId,
                name: 'charge-card',
                kind: 3, // CLIENT
                startTimeUnixNano: String(baseNs + 20n * ms),
                endTimeUnixNano: String(baseNs + 150n * ms),
                status: { code: 1 }, // OK
                attributes: [
                  { key: 'http.method', value: { stringValue: 'POST' } },
                  { key: 'payment.provider', value: { stringValue: 'stripe' } },
                ],
              },
              {
                traceId: checkoutTraceId,
                spanId: dbSpanId,
                parentSpanId: chargeSpanId,
                name: 'db-query',
                kind: 1, // INTERNAL
                startTimeUnixNano: String(baseNs + 30n * ms),
                endTimeUnixNano: String(baseNs + 100n * ms),
                status: { code: 1 }, // OK
                events: [
                  { name: 'cache.miss', timeUnixNano: String(baseNs + 40n * ms), attributes: [] },
                ],
                links: [
                  { traceId: inventoryTraceId, spanId: inventorySpanId, attributes: [] },
                ],
              },
            ],
          },
        ],
      },
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'inventory-service' } }],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: inventoryTraceId,
                spanId: inventorySpanId,
                name: 'GET /stock',
                kind: 2, // SERVER
                startTimeUnixNano: String(baseNs),
                endTimeUnixNano: String(baseNs + 50n * ms),
                status: { code: 1 }, // OK
              },
            ],
          },
        ],
      },
    ]);

    // Seed logs correlated with trace A (same trace_id)
    await apiClient.ingestLogs(apiKey, createTracedLogs(checkoutTraceId, 4));

    // Wait for data to be indexed
    await wait(2500);
  });

  test.beforeEach(async ({ page }) => {
    // Set auth state before each test
    await page.goto(TEST_FRONTEND_URL);
    await setAuthState(page, { id: 'test', email: 'test@test.com', name: 'Test', token: userToken }, userToken);

    // Also set the current organization ID in localStorage so the store can restore it
    await page.evaluate((orgId) => {
      localStorage.setItem('currentOrganizationId', orgId);
    }, organizationId);

    // Navigate to dashboard first to trigger organization loading
    await page.goto(`${TEST_FRONTEND_URL}/dashboard`);
    await page.waitForLoadState('load');
    await page.waitForSelector('nav, [class*="sidebar"], h1, h2', { timeout: 30000 });
  });

  test('1. Trace list shows the seeded trace with root service, span count and status', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces?project=${projectId}`);
    await page.waitForLoadState('load');

    await expect(page.getByRole('heading', { name: 'Traces', level: 1 })).toBeVisible();

    // Trace A row: root service, operation, span count and status
    // Columns: Start | Root (operation and service) | Duration | Spans | Status
    const checkoutRow = page.getByRole('row', { name: /POST \/checkout.*checkout-service.*200ms.*3.*OK/ });
    await expect(checkoutRow).toBeVisible({ timeout: 15000 });
    await expect(checkoutRow.getByRole('cell').nth(3)).toHaveText('3');

    // Trace B row is also listed
    const inventoryRow = page.getByRole('row', { name: /GET \/stock.*inventory-service.*50ms.*1.*OK/ });
    await expect(inventoryRow).toBeVisible();
  });

  test('2. Service and status filters narrow the list, clearing restores it', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces?project=${projectId}`);
    await page.waitForLoadState('load');

    const checkoutLink = page.getByRole('link', { name: 'POST /checkout' });
    const inventoryLink = page.getByRole('link', { name: 'GET /stock' });
    await expect(checkoutLink).toBeVisible({ timeout: 15000 });
    await expect(inventoryLink).toBeVisible();

    // Filter by root service of trace A, from the facet rail
    const rail = page.getByLabel('Trace filters');
    await rail.getByTitle('checkout-service').click();
    await expect(checkoutLink).toBeVisible();
    await expect(inventoryLink).toHaveCount(0, { timeout: 15000 });

    // Error-only filter on non-error traces empties the list
    await rail.getByRole('button', { name: /^Error/ }).click();
    await expect(checkoutLink).toHaveCount(0, { timeout: 15000 });
    await expect(inventoryLink).toHaveCount(0);

    // Resetting both filters restores both traces
    await rail.getByRole('button', { name: /^Error/ }).click();
    await rail.getByTitle('checkout-service').click();
    await expect(checkoutLink).toBeVisible({ timeout: 15000 });
    await expect(inventoryLink).toBeVisible();
  });

  test('3. Trace detail renders the waterfall and expand/collapse toggles child rows', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/${checkoutTraceId}?project=${projectId}`);
    await page.waitForLoadState('load');

    await expect(page.getByRole('heading', { name: 'POST /checkout', level: 1 })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('toolbar', { name: 'Trace view controls' })).toBeVisible();

    // Header facts: 3 spans across 2 services
    const header = page.getByTestId('trace-header');
    await expect(header.locator('dt', { hasText: 'Spans' }).locator('xpath=following-sibling::dd')).toHaveText('3');
    await expect(header.locator('dt', { hasText: 'Services' }).locator('xpath=following-sibling::dd')).toHaveText('2');

    // All spans expanded by default
    const chargeRow = page.getByRole('button', { name: /payment-service: charge-card/ });
    const dbRow = page.getByRole('button', { name: /payment-service: db-query/ });
    await expect(page.getByRole('button', { name: /checkout-service: POST \/checkout/ })).toBeVisible();
    await expect(chargeRow).toBeVisible();
    await expect(dbRow).toBeVisible();

    // Collapse the charge-card subtree: its child db-query disappears
    await chargeRow.getByRole('button', { name: 'Collapse children' }).click();
    await expect(dbRow).toHaveCount(0);
    await expect(chargeRow).toBeVisible();

    // Expand again: child row comes back
    await chargeRow.getByRole('button', { name: 'Expand children' }).click();
    await expect(dbRow).toBeVisible();

    // Toolbar collapse all / expand all
    await page.getByRole('button', { name: 'Collapse all' }).click();
    await expect(chargeRow).toHaveCount(0);
    await page.getByRole('button', { name: 'Expand all' }).click();
    await expect(dbRow).toBeVisible();
  });

  test('4. Clicking a span opens the detail panel with kind, status, duration and attributes', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/${checkoutTraceId}?project=${projectId}`);
    await page.waitForLoadState('load');

    const chargeRow = page.getByRole('button', { name: /payment-service: charge-card/ });
    await expect(chargeRow).toBeVisible({ timeout: 15000 });
    await chargeRow.click();

    const panel = page.getByRole('complementary', { name: 'Span details' });
    await expect(panel.getByRole('heading', { name: 'charge-card', level: 2 })).toBeVisible();
    await expect(panel).toContainText('payment-service');
    await expect(panel).toContainText('client span');
    await expect(panel.getByTestId('fact-duration')).toContainText(/\d+(\.\d+)?\s?(ms|s|m)/);

    // Details tab: span id and the seeded span attributes
    await expect(panel.getByText(chargeSpanId)).toBeVisible();
    const attributes = panel.getByRole('region', { name: 'Span attributes' });
    await expect(attributes.getByText('http.method')).toBeVisible();
    await expect(attributes.getByText('payment.provider')).toBeVisible();

    // Escape or the close button deselects
    await panel.getByRole('button', { name: 'Close span panel' }).click();
    await expect(page.getByRole('complementary', { name: 'Span details' })).toHaveCount(0);
  });

  test('5. "View logs" lands on logs filtered by the trace id', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/${checkoutTraceId}?project=${projectId}`);
    await page.waitForLoadState('load');

    await expect(page.getByRole('heading', { name: 'POST /checkout', level: 1 })).toBeVisible({ timeout: 15000 });
    await page.getByRole('link', { name: 'View logs' }).click();
    await page.waitForURL(/\/dashboard\/logs\?.*q=trace%3A/);

    // The query bar holds the trace clause and the seeded correlated logs are shown
    await expect(page.getByRole('combobox', { name: 'Log query' })).toHaveValue(`trace:${checkoutTraceId}`);
    const results = page.getByRole('region', { name: 'Results' });
    await expect(results.getByText(checkoutTraceId.substring(0, 8)).first()).toBeVisible({ timeout: 20000 });
    await expect(results.getByText(/traced log/i).first()).toBeVisible();
  });

  test('6. A log\'s trace id link navigates back to the trace detail', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/logs?q=trace%3A${checkoutTraceId}&project=${projectId}`);
    await page.waitForLoadState('load');

    // Open the first log's details panel
    const results = page.getByRole('region', { name: 'Results' });
    await expect(results.getByRole('row').nth(1)).toBeVisible({ timeout: 20000 });
    await results.getByRole('row').nth(1).click();

    // Follow the trace link (the trace id renders as a link to the trace detail)
    const details = page.getByRole('complementary', { name: 'Log details' });
    const viewTraceLink = details.locator(`a[href*="/dashboard/traces/${checkoutTraceId}"]`).first();
    await expect(viewTraceLink).toBeVisible({ timeout: 15000 });
    await viewTraceLink.click();

    await page.waitForURL(new RegExp(`/dashboard/traces/${checkoutTraceId}`));
    await expect(page.getByRole('heading', { name: 'POST /checkout', level: 1 })).toBeVisible({ timeout: 15000 });
    await expect(page.getByRole('toolbar', { name: 'Trace view controls' })).toBeVisible();
  });

  test('7. Views, search, span links and a shared link that reopens on the same span', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces/${checkoutTraceId}?project=${projectId}`);
    await page.waitForLoadState('load');

    const toolbar = page.getByRole('toolbar', { name: 'Trace view controls' });
    await expect(toolbar).toBeVisible({ timeout: 15000 });

    // Flame graph view is reflected in the URL and renders a block per span
    await toolbar.getByRole('tab', { name: 'Flame graph' }).click();
    await expect(page).toHaveURL(/view=flame/);
    await expect(page.getByRole('button', { name: /payment-service: charge-card/ })).toBeVisible();

    // Stats view shows the self time column
    await toolbar.getByRole('tab', { name: 'Stats' }).click();
    await expect(page).toHaveURL(/view=stats/);
    await expect(page.getByRole('columnheader', { name: /Self time/ })).toBeVisible();

    // Back to the waterfall, search narrows to the matching span
    await toolbar.getByRole('tab', { name: 'Waterfall' }).click();
    await expect(page).not.toHaveURL(/view=/);
    await toolbar.getByRole('searchbox', { name: 'Search spans' }).fill('db-query');
    await expect(page.getByTestId('match-counter')).toHaveText(/1/);

    // Select the span that carries a link and an event
    const dbRow = page.getByRole('button', { name: /payment-service: db-query/ });
    await dbRow.click();
    await expect(page).toHaveURL(new RegExp(`span=${dbSpanId}`));

    // A second click on the selected span keeps it selected
    await dbRow.click();
    const panel = page.getByRole('complementary', { name: 'Span details' });
    await expect(panel.getByRole('heading', { name: 'db-query', level: 2 })).toBeVisible();

    // Events and Links tabs show the seeded data
    await panel.getByRole('tab', { name: /^Events/ }).click();
    await expect(panel.getByText('cache.miss')).toBeVisible();
    await panel.getByRole('tab', { name: /^Links/ }).click();
    await expect(panel.getByText(inventoryTraceId)).toBeVisible();
    await expect(panel.getByRole('link', { name: `Open trace ${inventoryTraceId}` })).toBeVisible();

    // Copy link carries ?span=, and opening it reselects the same span
    await page.getByRole('button', { name: 'Copy link' }).click();
    const shared = await page.evaluate(() => navigator.clipboard.readText());
    expect(shared).toContain(`span=${dbSpanId}`);

    await page.goto(shared);
    await page.waitForLoadState('load');
    const reopened = page.getByRole('complementary', { name: 'Span details' });
    await expect(reopened.getByRole('heading', { name: 'db-query', level: 2 })).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(new RegExp(`span=${dbSpanId}`));
    expect(shared).not.toContain('view=');

    // On the flame graph the copied link keeps the view as well as the span
    await page.getByRole('toolbar', { name: 'Trace view controls' }).getByRole('tab', { name: 'Flame graph' }).click();
    await expect(page).toHaveURL(/view=flame/);
    await page.getByRole('button', { name: 'Copy link' }).click();
    const sharedFlame = await page.evaluate(() => navigator.clipboard.readText());
    expect(sharedFlame).toContain(`span=${dbSpanId}`);
    expect(sharedFlame).toContain('view=flame');

    await page.goto(sharedFlame);
    await page.waitForLoadState('load');
    await expect(page.getByTestId('flame-scroll')).toBeVisible({ timeout: 15000 });
    await expect(
      page.getByRole('complementary', { name: 'Span details' }).getByRole('heading', { name: 'db-query', level: 2 })
    ).toBeVisible();

    // Escape deselects
    await page.keyboard.press('Escape');
    await expect(page.getByRole('complementary', { name: 'Span details' })).toHaveCount(0);
  });

  test('8. Rail, peek sheet with J/K, saved views, operations click-through and reload on ?peek=', async ({ page }) => {
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces?project=${projectId}`);
    await page.waitForLoadState('load');

    const rows = page.locator('[data-trace-row]');
    const rail = page.getByLabel('Trace filters');
    await expect(rows).toHaveCount(2, { timeout: 15000 });

    // Status facet: no trace has an error, so Error empties the list, and clicking again restores it
    await rail.getByRole('button', { name: /^Error/ }).click();
    await expect(rows).toHaveCount(0, { timeout: 15000 });
    await rail.getByRole('button', { name: /^Error/ }).click();
    await expect(rows).toHaveCount(2, { timeout: 15000 });

    // Service facet narrows to one row
    await rail.getByTitle('checkout-service').click();
    await expect(rows).toHaveCount(1, { timeout: 15000 });
    await rail.getByTitle('checkout-service').click();
    await expect(rows).toHaveCount(2, { timeout: 15000 });

    // A plain click on a row opens the peek sheet with the waterfall and puts peek= in the URL
    const firstId = await rows.first().getAttribute('data-trace-id');
    expect(firstId).toBeTruthy();
    await rows.first().getByRole('cell').first().click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible({ timeout: 15000 });
    await expect(page).toHaveURL(new RegExp(`peek=${firstId}`));
    await expect(
      sheet.getByRole('button', { name: /(checkout-service: POST \/checkout)|(inventory-service: GET \/stock)/ }).first()
    ).toBeVisible({ timeout: 15000 });

    // J steps to the next trace and updates peek=
    await page.keyboard.press('j');
    await expect(page).not.toHaveURL(new RegExp(`peek=${firstId}`), { timeout: 10000 });
    await expect(page).toHaveURL(/peek=[0-9a-f]{32}/);

    // K goes back
    await page.keyboard.press('k');
    await expect(page).toHaveURL(new RegExp(`peek=${firstId}`), { timeout: 10000 });

    // Reloading on ?peek= shows the sheet again
    await page.reload();
    await page.waitForLoadState('load');
    await expect(page.getByRole('dialog')).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL(new RegExp(`peek=${firstId}`));

    // Escape closes the sheet and drops peek=
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 10000 });
    await expect(page).not.toHaveURL(/peek=/);

    // Save a view with the service filter, then reopen it from a clean list
    await rail.getByTitle('checkout-service').click();
    await expect(rows).toHaveCount(1, { timeout: 15000 });
    await page.getByRole('button', { name: 'Saved views' }).click();
    await page.getByRole('button', { name: 'Save current view' }).click();
    const viewName = `Checkout only ${Date.now()}`;
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Name').fill(viewName);
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(dialog).toHaveCount(0, { timeout: 10000 });

    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces?project=${projectId}`);
    await page.waitForLoadState('load');
    await expect(rows).toHaveCount(2, { timeout: 15000 });
    await page.getByRole('button', { name: 'Saved views' }).click();
    await page.getByRole('button', { name: viewName, exact: true }).click();
    await expect(page).toHaveURL(/view=/);
    await expect(rows).toHaveCount(1, { timeout: 15000 });

    // Operations tab: a row click lands on the Traces tab filtered by the operation and sorted by duration
    await page.goto(`${TEST_FRONTEND_URL}/dashboard/traces?project=${projectId}`);
    await page.waitForLoadState('load');
    await page.getByRole('tab', { name: /^Operations/ }).click();
    await page.getByRole('row', { name: /checkout-service POST \/checkout/ }).click();
    await expect(page).toHaveURL(/operation=POST/, { timeout: 15000 });
    await expect(page).toHaveURL(/sortBy=duration/);
    await expect(page.getByRole('tab', { name: /^Traces/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[data-trace-row]').first()).toBeVisible({ timeout: 15000 });
  });
});
