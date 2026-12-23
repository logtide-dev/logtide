<script lang="ts">
  import type { PipelineStep } from '$lib/api/log-pipeline';
  import { Card, CardContent, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Tabs, TabsContent, TabsList, TabsTrigger } from '$lib/components/ui/tabs';
  import RecentLogsPreview from './RecentLogsPreview.svelte';
  import PasteLogPreview from './PasteLogPreview.svelte';
  import FlaskConical from '@lucide/svelte/icons/flask-conical';

  interface Props {
    organizationId: string;
    steps: PipelineStep[];
    /** Project of the pipeline. Null for an organization-wide one: the preview asks which. */
    projectId?: string | null;
  }
  let { organizationId, steps, projectId = null }: Props = $props();
</script>

<Card>
  <Tabs value="recent">
    <CardHeader class="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
      <CardTitle class="flex items-center gap-2">
        <FlaskConical class="h-4 w-4" aria-hidden="true" />
        Try it
      </CardTitle>
      <TabsList aria-label="What to try the pipeline on">
        <TabsTrigger value="recent">Recent logs</TabsTrigger>
        <TabsTrigger value="paste">Paste a log</TabsTrigger>
      </TabsList>
    </CardHeader>
    <CardContent class="space-y-4">
      {#if steps.length === 0}
        <p class="text-sm text-muted-foreground">Add at least one step to try the pipeline.</p>
      {/if}
      <TabsContent value="recent" class="mt-0 space-y-4">
        <RecentLogsPreview {organizationId} {steps} {projectId} />
      </TabsContent>
      <TabsContent value="paste" class="mt-0 space-y-4">
        <PasteLogPreview {organizationId} {steps} />
      </TabsContent>
    </CardContent>
  </Tabs>
</Card>
