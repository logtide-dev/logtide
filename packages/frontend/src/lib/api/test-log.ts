/**
 * "Send a test log": one log through the public ingest endpoint with an API
 * key, the same way an application sends its own.
 */
export async function sendTestLog(target: { ingestUrl: string; apiKey: string; service: string }): Promise<void> {
  const response = await fetch(target.ingestUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': target.apiKey },
    body: JSON.stringify({
      logs: [
        {
          time: new Date().toISOString(),
          service: target.service,
          level: 'info',
          message: 'Test log from LogTide setup',
        },
      ],
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.message ?? body.error ?? `The test log was not accepted (HTTP ${response.status})`);
  }
  if (!body.received) {
    throw new Error(body.rejected?.[0]?.reason ?? 'The test log was not stored');
  }
}
