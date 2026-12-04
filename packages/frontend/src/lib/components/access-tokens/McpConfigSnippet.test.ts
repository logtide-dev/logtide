import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/svelte';

vi.mock('$lib/config', () => ({ getApiUrl: () => 'https://logs.example.com' }));

import McpConfigSnippet from './McpConfigSnippet.svelte';

function configOf(container: HTMLElement) {
  return JSON.parse(container.querySelector('pre')!.textContent!);
}

describe('McpConfigSnippet', () => {
  it('uses a placeholder without a token', () => {
    const { container } = render(McpConfigSnippet);
    expect(configOf(container)).toEqual({
      mcpServers: {
        logtide: {
          type: 'http',
          url: 'https://logs.example.com/mcp',
          headers: { Authorization: 'Bearer YOUR_TOKEN' },
        },
      },
    });
  });

  it('embeds the token', () => {
    const { container } = render(McpConfigSnippet, { token: 'lta_abc' });
    expect(configOf(container).mcpServers.logtide.headers.Authorization).toBe('Bearer lta_abc');
  });
});
