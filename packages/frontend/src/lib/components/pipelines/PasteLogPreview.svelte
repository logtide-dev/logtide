<script lang="ts">
  import { logPipelineAPI, type PipelineStep, type PreviewResult } from '$lib/api/log-pipeline';
  import Textarea from '$lib/components/ui/textarea/textarea.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import FlaskConical from '@lucide/svelte/icons/flask-conical';
  import CheckCircle from '@lucide/svelte/icons/check-circle';
  import AlertCircle from '@lucide/svelte/icons/alert-circle';

  interface Props {
    organizationId: string;
    steps: PipelineStep[];
  }
  let { organizationId, steps }: Props = $props();

  const uid = $props.id();
  let sampleMessage = $state('');
  let result = $state<PreviewResult | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);

  async function runPreview() {
    if (!sampleMessage.trim()) return;
    loading = true;
    error = null;
    result = null;
    try {
      result = await logPipelineAPI.preview(organizationId, steps, sampleMessage);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Preview failed';
    } finally {
      loading = false;
    }
  }
</script>

<div class="space-y-2">
  <Label for="{uid}-sample">Sample log message</Label>
  <Textarea
    id="{uid}-sample"
    bind:value={sampleMessage}
    rows={3}
    class="font-mono text-sm"
    placeholder={'192.168.1.1 - - [01/Jan/2025:00:00:00 +0000] "GET /api/health HTTP/1.1" 200 42'}
    disabled={loading}
  />
  <p class="text-xs text-muted-foreground">Masking rules are not applied to a pasted text.</p>
</div>

<Button onclick={runPreview} disabled={loading || !sampleMessage.trim() || steps.length === 0} class="gap-2">
  {#if loading}
    <Spinner size="sm" />
    Running...
  {:else}
    <FlaskConical class="h-4 w-4" aria-hidden="true" />
    Run preview
  {/if}
</Button>

{#if error}
  <div class="flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive-text" role="alert">
    <AlertCircle class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
    {error}
  </div>
{/if}

{#if result}
  <div class="space-y-3" role="status">
    <div class="space-y-2">
      <p class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Step results</p>
      {#each result.steps as stepResult, i}
        <div class="flex items-start gap-2 rounded-md border p-3 text-sm">
          <div class="mt-0.5 shrink-0">
            {#if stepResult.error}
              <AlertCircle class="h-4 w-4 text-destructive-text" aria-hidden="true" />
            {:else}
              <CheckCircle class="h-4 w-4 text-success-text" aria-hidden="true" />
            {/if}
          </div>
          <div class="min-w-0 flex-1">
            <span class="font-medium">Step {i + 1}</span>
            <span class="ml-1 text-muted-foreground">({stepResult.step.type})</span>
            {#if stepResult.error}
              <p class="mt-0.5 text-xs text-destructive-text">{stepResult.error}</p>
            {:else}
              <p class="mt-0.5 text-xs text-muted-foreground">
                {Object.keys(stepResult.extracted).length} field(s) extracted
              </p>
            {/if}
          </div>
        </div>
      {/each}
    </div>

    <div class="space-y-1.5">
      <p class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Merged output</p>
      <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs">{JSON.stringify(result.merged, null, 2)}</pre>
    </div>
  </div>
{/if}
