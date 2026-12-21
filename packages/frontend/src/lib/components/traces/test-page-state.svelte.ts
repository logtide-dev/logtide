// Reactive stand-in for SvelteKit's `$app/state` page, used by component tests
// that need `page.url` changes (from a mocked `goto`) to re-run effects.
export const page = $state<{ url: URL }>({ url: new URL('http://localhost/dashboard/traces') });

/** `target` is a query string, or a view below the list with its query (`/analyze?gb=service`). */
export function setPageUrl(target: string): void {
  page.url = new URL(`http://localhost/dashboard/traces${target}`);
}
