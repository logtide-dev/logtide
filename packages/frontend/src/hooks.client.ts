import { hub } from '@logtide/core';
import { initLogtide, logtideHandleError } from '@logtide/sveltekit';
import { env } from '$env/dynamic/public';
import { isStoppedNavigation } from '$lib/utils/navigation-noise';
import { scrubClient } from '$lib/utils/telemetry-scrub';

// Initialize client-side logging with full browser SDK features
// A navigation stopped by a guard, or replaced by a newer one, rejects the goto() that started it.
// Added before the SDK so that it is neither printed nor reported.
window.addEventListener('unhandledrejection', (event) => {
  if (!isStoppedNavigation(event.reason)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
});

const dsn = env.PUBLIC_LOGTIDE_DSN || '';
if (dsn) {
  initLogtide({
    dsn,
    service: 'logtide-frontend-client',
    environment: env.PUBLIC_NODE_ENV || 'production',
    release: env.PUBLIC_APP_VERSION || '1.10.1',
    debug: env.PUBLIC_NODE_ENV === 'development',
    browser: {
      // Core Web Vitals (LCP, INP, CLS, TTFB)
      webVitals: true,
      webVitalsSampleRate: 1.0,
      // Track user clicks/inputs as breadcrumbs
      clickBreadcrumbs: true,
      // Track fetch/XHR as breadcrumbs (auto-skips logtide API)
      networkBreadcrumbs: { captureQueryParams: false },
      // Buffer logs offline, flush on reconnect + sendBeacon on unload
      offlineResilience: true,
    },
  });

  // Nothing has been sent yet: from here on addresses leave as origin and path.
  const client = hub.getClient();
  scrubClient(client);

  // Capture initial page load
  if (client) {
    client.captureLog('info', `pageview ${window.location.pathname}`, {
      'page.url': window.location.href,
      'page.pathname': window.location.pathname,
      'page.referrer': document.referrer || undefined,
      'browser.userAgent': navigator.userAgent,
    });
  }
}

export const handleError = logtideHandleError();
