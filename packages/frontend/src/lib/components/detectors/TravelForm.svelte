<!-- What an impossible travel detector looks at, and its trial on the last 30 days. -->
<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { detectorsAPI, type SignInDefinition, type TravelConfig, type TravelPreview } from '$lib/api/detectors';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { SelectField } from '$lib/components/ui/select';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { fromList, toList } from './detector-form';

  interface Props {
    organizationId: string;
    projects: Array<{ id: string; name: string }>;
    initial?: TravelConfig;
    /** The initial settings are already at work, so they need no new trial. */
    trusted?: boolean;
    projectId?: string;
    /** The configuration to save, null while something is missing. */
    config: TravelConfig | null;
    /** Whether exactly this configuration has been tried. */
    tried: boolean;
    /** The button of the trial is outside, next to the one that saves: it calls trial(). */
    trialOutside?: boolean;
    trying?: boolean;
  }

  let {
    organizationId,
    projects,
    initial,
    trusted = false,
    projectId = $bindable(''),
    config = $bindable(null),
    tried = $bindable(false),
    trialOutside = false,
    trying = $bindable(false),
  }: Props = $props();

  const uid = $props.id();

  interface Source {
    key: number;
    name: string;
    query: string;
    userFields: string;
    ipFields: string;
    geoField: string;
    pipeline: Array<Record<string, unknown>> | null;
  }

  let nextKey = 0;
  const row = (s: Partial<TravelConfig['signIns'][number]> = {}, pipeline: Source['pipeline'] = null): Source => ({
    key: nextKey++,
    name: s.name ?? '',
    query: s.query ?? '',
    userFields: (s.userFields ?? []).join(', '),
    ipFields: (s.ipFields ?? []).join(', '),
    geoField: s.geoField ?? 'geo',
    pipeline,
  });

  const start = untrack(() => initial);
  let sources = $state<Source[]>((start?.signIns ?? []).map((s) => row(s)));
  let maxSpeed = $state(String(start?.maxSpeedKmh ?? 900));
  let minDistance = $state(String(start?.minDistanceKm ?? 500));
  let excluded = $state(fromList(start?.excludedUsers));
  let vpn = $state(fromList(start?.vpnRanges));
  let office = $state(fromList(start?.officeRanges));

  let definitions = $state<SignInDefinition[]>([]);
  let preview = $state<TravelPreview | null>(null);
  let triedKey = $state('');
  let trialPart = $state<HTMLElement | null>(null);
  let error = $state('');

  $effect(() => {
    const org = organizationId;
    detectorsAPI
      .definitions(org)
      .then((res) => (definitions = res.definitions))
      .catch(() => (definitions = []));
  });

  const built = $derived.by<TravelConfig | null>(() => {
    const signIns = sources.map((s) => ({
      ...(s.name.trim() && { name: s.name.trim() }),
      query: s.query.trim(),
      userFields: toList(s.userFields),
      ipFields: toList(s.ipFields),
      geoField: s.geoField.trim() || 'geo',
    }));
    if (!signIns.length || signIns.some((s) => !s.query || !s.userFields.length || !s.ipFields.length)) return null;
    return {
      signIns,
      maxSpeedKmh: Number(maxSpeed),
      minDistanceKm: Number(minDistance),
      excludedUsers: toList(excluded),
      vpnRanges: toList(vpn),
      officeRanges: toList(office),
    };
  });
  const key = $derived(JSON.stringify([projectId, built]));

  $effect(() => {
    config = built;
    if (trusted && built && untrack(() => !triedKey)) triedKey = untrack(() => key);
    tried = built !== null && triedKey === key;
  });

  export async function trial() {
    if (!built) return;
    const asked = key;
    trying = true;
    error = '';
    preview = null;
    try {
      const result = await detectorsAPI.preview<TravelPreview>(organizationId, 'impossible_travel', projectId || null, built);
      preview = result;
      triedKey = asked;
    } catch (e) {
      error = e instanceof Error ? e.message : 'The trial failed';
    } finally {
      trying = false;
    }
    if (!trialOutside) return;
    await tick();
    trialPart?.scrollIntoView?.({ block: 'nearest' });
  }

  const n = (v: number) => v.toLocaleString('en-US');
  const SHOWN = 20;
</script>

<div class="space-y-4">
  <div class="space-y-1">
    <Label for="{uid}-project">Project</Label>
    <SelectField
      id="{uid}-project"
      class="w-full md:w-80"
      bind:value={projectId}
      options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
    />
  </div>

  <fieldset class="space-y-3">
    <legend class="text-sm font-medium">Where successful sign-ins are</legend>
    {#each sources as source, i (source.key)}
      <div class="space-y-3 rounded-md border border-border p-3" role="group" aria-label="Sign-in source {i + 1}">
        <div class="grid gap-3 md:grid-cols-2">
          <label class="space-y-1 text-sm">
            <span>Name</span>
            <Input bind:value={source.name} placeholder="VPN gateway" />
          </label>
          <label class="space-y-1 text-sm">
            <span>Search that finds only successful sign-ins</span>
            <Input bind:value={source.query} class="font-mono" />
          </label>
          <label class="space-y-1 text-sm">
            <span>Field with the user</span>
            <Input bind:value={source.userFields} class="font-mono" />
          </label>
          <label class="space-y-1 text-sm">
            <span>Field with the IP address</span>
            <Input bind:value={source.ipFields} class="font-mono" />
          </label>
          <label class="space-y-1 text-sm">
            <span>Field where a geoip step puts the place</span>
            <Input bind:value={source.geoField} class="font-mono" />
          </label>
        </div>
        {#if source.pipeline}
          <FoldSection id="{uid}-steps-{source.key}" level={3} title="These logs need pipeline steps first">
            <p class="text-sm text-muted-foreground">
              Add these steps to a <a class="underline" href="/dashboard/settings/pipelines">log pipeline</a> of the project.
              Logs stored before that cannot be read.
            </p>
            <pre class="mt-2 overflow-x-auto rounded-md bg-muted p-2 text-xs">{JSON.stringify(source.pipeline, null, 2)}</pre>
          </FoldSection>
        {/if}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Remove sign-in source {i + 1}"
          onclick={() => (sources = sources.filter((s) => s.key !== source.key))}
        >
          Remove
        </Button>
      </div>
    {/each}
    {#if sources.length < 5}
      <div class="flex flex-wrap gap-2">
        {#each definitions as d (d.id)}
          <Button
            type="button"
            variant="outline"
            size="sm"
            title={d.description}
            onclick={() => (sources = [...sources, row(d.source, d.pipeline)])}
          >
            Add {d.name}
          </Button>
        {/each}
        <Button type="button" variant="outline" size="sm" onclick={() => (sources = [...sources, row()])}>
          Add your own
        </Button>
      </div>
    {/if}
  </fieldset>

  <FoldSection id="{uid}-limits" level={3} title="Limits, shared accounts and known addresses">
    <div class="grid gap-3 md:grid-cols-2">
      <label class="space-y-1 text-sm">
        <span>Faster than (km per hour)</span>
        <Input type="number" min="100" max="5000" bind:value={maxSpeed} />
      </label>
      <label class="space-y-1 text-sm">
        <span>And farther apart than (km)</span>
        <Input type="number" min="50" max="5000" bind:value={minDistance} />
      </label>
      <label class="space-y-1 text-sm">
        <span>Accounts never judged, one per line</span>
        <Textarea bind:value={excluded} placeholder="root" />
      </label>
      <label class="space-y-1 text-sm">
        <span>VPN or proxy addresses and ranges (ignored)</span>
        <Textarea bind:value={vpn} placeholder="203.0.113.0/24" />
      </label>
      <label class="space-y-1 text-sm">
        <span>Office addresses and ranges (real places)</span>
        <Textarea bind:value={office} />
      </label>
    </div>
  </FoldSection>

  <section bind:this={trialPart} class="scroll-my-20 space-y-2 empty:hidden" aria-label="Trial">
    {#if !trialOutside}<div class="flex flex-wrap items-center gap-3">
      <Button type="button" variant="outline" disabled={!built || trying} onclick={trial}>
        {trying ? 'Trying...' : 'Try on the last 30 days'}
      </Button>
      <span class="text-sm text-muted-foreground">Nothing is stored or sent.</span>
    </div>{/if}
    {#if error}
      <p role="alert" class="text-sm text-destructive-text">{error}</p>
    {/if}
    <div role="status" class="space-y-2 text-sm">
      {#if preview && triedKey !== key}
        <p>The settings changed since this trial. Try again.</p>
      {:else if preview}
        <p class="font-medium">
          {n(preview.alerts.length)} {preview.alerts.length === 1 ? 'alert' : 'alerts'} from {n(preview.signIns)}
          sign-ins of {n(preview.users)} users ({n(preview.logs)} matching logs).
        </p>
        {#if preview.logs === 0}
          <p>No log matched. Check the search, and that the logs are in this project.</p>
        {/if}
        {#if preview.unreadable.noUser || preview.unreadable.noPlace}
          <p>
            Not usable: {n(preview.unreadable.noUser)} without a user, {n(preview.unreadable.noPlace)} without a place.
            Those sign-ins are not compared.
          </p>
        {/if}
        {#if preview.truncated}
          <p>There are more logs than a trial reads, so only part of them was judged.</p>
        {/if}
        <p class="text-muted-foreground">
          The trial does not know what you decide about addresses later, or which addresses several users share.
        </p>
      {/if}
    </div>
    {#if preview && preview.alerts.length > 0 && triedKey === key}
      <ul class="divide-y divide-border rounded-md border border-border text-sm" aria-label="Alerts of the trial">
        {#each preview.alerts.slice(0, SHOWN) as alert, i (i)}
          <li class="px-3 py-2">
            <span class="break-all font-medium">{alert.userKey}</span>: {alert.from.place} to {alert.to.place},
            {n(alert.distanceKm)} km{alert.speedKmh === null ? ' at the same time' : ` at ${n(alert.speedKmh)} km/h`},
            <Timestamp value={alert.to.time} precision="minute" />
          </li>
        {/each}
      </ul>
      {#if preview.alerts.length > SHOWN}
        <p class="text-sm text-muted-foreground">And {n(preview.alerts.length - SHOWN)} more.</p>
      {/if}
    {/if}
  </section>
</div>
