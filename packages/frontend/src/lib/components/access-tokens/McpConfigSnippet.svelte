<script lang="ts">
  import { getApiUrl } from '$lib/config';
  import { resolveEndpoints } from '$lib/components/connect/endpoints';
  import CopyButton from '$lib/components/app/CopyButton.svelte';

  interface Props {
    /** The full token to embed. Without one the snippet shows a placeholder. */
    token?: string;
  }

  let { token }: Props = $props();

  // Same endpoint resolution as the Connect snippets: handles a same-origin
  // reverse proxy (empty API URL), ports and base paths.
  const url = $derived(`${resolveEndpoints(getApiUrl(), window.location.origin).apiUrl}/mcp`);

  const config = $derived(
    JSON.stringify(
      {
        mcpServers: {
          logtide: {
            type: 'http',
            url,
            headers: { Authorization: `Bearer ${token ?? 'YOUR_TOKEN'}` },
          },
        },
      },
      null,
      2,
    ),
  );
</script>

<div class="space-y-3">
  <div class="space-y-1">
    <p class="text-sm font-medium">MCP endpoint</p>
    <code class="block font-mono text-xs bg-muted border border-input rounded-md px-3 py-2 break-all">{url}</code>
  </div>

  <div class="bg-muted p-3 rounded-md space-y-1">
    <div class="flex items-center justify-between">
      <p class="text-xs font-medium">Client configuration</p>
      <CopyButton value={config} ariaLabel="Copy MCP configuration" />
    </div>
    <pre class="text-xs text-muted-foreground overflow-x-auto whitespace-pre-wrap break-all">{config}</pre>
  </div>
</div>
