<script lang="ts">
  import { tick } from 'svelte';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { aiPricesAPI, type ModelPrice, type PriceTier } from '$lib/api/ai-prices';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Badge } from '$lib/components/ui/badge';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '$lib/components/ui/table';
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import { isMobile } from '$lib/stores/media-query';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Trash2 from '@lucide/svelte/icons/trash-2';

  const orgId = $derived($organizationStore.currentOrganization?.id ?? null);
  const role = $derived($organizationStore.currentOrganization?.role ?? null);
  const canEdit = $derived(role === 'owner' || role === 'admin');

  let models = $state.raw<ModelPrice[]>([]);
  let downloadEnabled = $state(true);
  let seenUnavailable = $state(false);
  let loading = $state(true);
  let error = $state<string | null>(null);

  $effect(() => {
    if (orgId) void load(orgId);
  });

  async function load(id: string) {
    loading = true;
    error = null;
    try {
      const result = await aiPricesAPI.list(id);
      if (id !== orgId) return;
      models = result.models;
      downloadEnabled = result.downloadEnabled;
      seenUnavailable = result.seenUnavailable;
    } catch (e) {
      if (id !== orgId) return;
      models = [];
      seenUnavailable = false;
      error = e instanceof Error ? e.message : 'Could not load the prices';
    } finally {
      if (id === orgId) loading = false;
    }
  }

  const SOURCES = { organization: 'Yours', downloaded: 'Downloaded', bundled: 'Included' } as const;
  const COLUMNS = [
    ['input', 'Input'],
    ['output', 'Output'],
    ['cacheRead', 'Cache read'],
    ['cacheWrite', 'Cache write'],
  ] as const;
  const fmt = (n: number) => n.toLocaleString('en-US');
  /** A price per million tokens, with as many decimals as it has. */
  const usd = (n: number | null) => (n === null ? 'as input' : `$${n.toLocaleString('en-US', { maximumFractionDigits: 6 })}`);

  /** The form holds text: an empty cache price is one that is not set. */
  interface TierForm {
    minInput: string;
    input: string;
    output: string;
    cacheRead: string;
    cacheWrite: string;
  }

  const emptyTier = (): TierForm => ({ minInput: '', input: '', output: '', cacheRead: '', cacheWrite: '' });
  const toForm = (t: PriceTier): TierForm => ({
    minInput: String(t.minInput),
    input: String(t.input),
    output: String(t.output),
    cacheRead: t.cacheRead === null ? '' : String(t.cacheRead),
    cacheWrite: t.cacheWrite === null ? '' : String(t.cacheWrite),
  });
  const today = () => new Date().toISOString().slice(0, 10);

  let dialogOpen = $state(false);
  let adding = $state(false);
  let saving = $state(false);
  let provider = $state('');
  let model = $state('');
  let validFrom = $state(today());
  let tiers = $state<TierForm[]>([emptyTier()]);

  let removing = $state<ModelPrice | null>(null);
  let removeOpen = $state(false);
  let removeBusy = $state(false);

  function open(row: ModelPrice | null) {
    adding = row === null;
    provider = row?.provider ?? '';
    model = row?.model ?? '';
    validFrom = today();
    tiers = row?.price ? row.price.tiers.map(toForm) : [{ ...emptyTier(), minInput: '0' }];
    attempted = false;
    dialogOpen = true;
  }

  /** A number from the field, null when empty, NaN when it is not a price. A comma works as in "1,5". */
  const amount = (value: string): number | null => {
    const text = String(value).trim();
    if (text === '') return null;
    // "1,500" could be fifteen hundred: a comma is a decimal sign only where it cannot group thousands.
    const comma = /^(\d+),(\d+)$/.exec(text);
    const n = comma ? (comma[1] === '0' || comma[2].length !== 3 ? Number(`${comma[1]}.${comma[2]}`) : Number.NaN) : Number(text);
    return Number.isFinite(n) && n >= 0 ? n : Number.NaN;
  };

  const PRICE_HINT = 'Enter a price such as 1.5';
  // Shows what is wrong once the user tried to save.
  let attempted = $state(false);

  /** What is wrong, by the id of the field, in the order of the form. */
  const fieldErrors = $derived.by((): Record<string, string> => {
    const errors: Record<string, string> = {};
    if (adding && !model.trim()) errors['price-model'] = 'Enter the model name';
    if (!validFrom) errors['price-from'] = 'Choose the day the price applies from';
    for (const [i, form] of tiers.entries()) {
      if (i > 0 && !/^[1-9]\d*$/.test(String(form.minInput).trim())) {
        errors[`price-${i}-min`] = 'Enter a whole number of tokens, without separators';
      }
      for (const [key] of COLUMNS) {
        const n = amount(form[key]);
        const required = key === 'input' || key === 'output';
        if (Number.isNaN(n) || (required && n === null)) errors[`price-${i}-${key}`] = PRICE_HINT;
      }
    }
    return errors;
  });

  const readTiers = (): PriceTier[] =>
    tiers.map((form, i) => ({
      minInput: i === 0 ? 0 : Number(form.minInput),
      input: amount(form.input) as number,
      output: amount(form.output) as number,
      cacheRead: amount(form.cacheRead),
      cacheWrite: amount(form.cacheWrite),
    }));

  async function save() {
    const id = orgId;
    if (!id) return;
    const first = Object.keys(fieldErrors)[0];
    if (first) {
      attempted = true;
      await tick();
      document.getElementById(first)?.focus();
      return;
    }
    const parsed = readTiers();
    saving = true;
    try {
      await aiPricesAPI.set({ organizationId: id, provider: provider.trim(), model: model.trim(), validFrom, tiers: parsed });
      toastStore.success('Price saved');
      dialogOpen = false;
      await load(id);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not save the price');
    } finally {
      saving = false;
    }
  }

  async function remove() {
    const id = orgId;
    if (!id || !removing) return;
    removeBusy = true;
    try {
      await aiPricesAPI.remove(id, removing.provider, removing.model);
      toastStore.success('Price removed');
      removeOpen = false;
      await load(id);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not remove the price');
    } finally {
      removeBusy = false;
    }
  }
</script>

<svelte:head>
  <title>AI prices - LogTide</title>
</svelte:head>

{#snippet actions(row: ModelPrice)}
  {#if row.price}
    <Button variant="ghost" size="icon" class="size-8" aria-label="Edit price of {row.model}" onclick={() => open(row)}>
      <Pencil class="size-4" aria-hidden="true" />
    </Button>
  {:else}
    <Button variant="outline" size="sm" aria-label="Set price for {row.model}" onclick={() => open(row)}>Set price</Button>
  {/if}
  {#if row.custom}
    <Button
      variant="ghost"
      size="icon"
      class="size-8"
      aria-label="Remove your price of {row.model}"
      onclick={() => {
        removing = row;
        removeOpen = true;
      }}
    >
      <RotateCcw class="size-4" aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

{#snippet source(row: ModelPrice)}
  {#if row.price}
    <Badge variant={row.price.source === 'organization' ? 'default' : 'secondary'}>{SOURCES[row.price.source]}</Badge>
    {#each row.price.tiers.filter((t) => t.minInput > 0) as t (t.minInput)}
      <span class="block whitespace-nowrap text-xs text-muted-foreground">over {fmt(t.minInput)} input tokens</span>
    {/each}
  {:else}
    <Badge variant="outline">Not set</Badge>
  {/if}
{/snippet}

{#snippet amounts(row: ModelPrice, key: (typeof COLUMNS)[number][0])}
  {#if row.price}
    {#each row.price.tiers as t (t.minInput)}
      <span class="block {t.minInput > 0 ? 'text-xs text-muted-foreground' : ''}">{usd(t[key])}</span>
    {/each}
  {:else}
    <span class="text-muted-foreground">-</span>
  {/if}
{/snippet}

<div class="space-y-6">
  <PageHeader title="AI prices" description="US dollars per million tokens, used to cost the model calls in your traces.">
    {#snippet actions()}
      {#if canEdit}
        <Button size="sm" class="gap-1.5" onclick={() => open(null)}>
          <Plus class="size-4" aria-hidden="true" />
          Add model
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if !canEdit}
    <ReadOnlyNotice what="AI prices" />
  {/if}

  {#if seenUnavailable && !loading}
    <p role="status" class="rounded-md border border-warning/40 px-3 py-2 text-sm text-muted-foreground">
      The models called in the last 7 days could not be read. Only those with a price of yours are listed.
    </p>
  {/if}

  <Card>
    <CardHeader>
      <CardTitle>Models</CardTitle>
      <CardDescription>
        The models called in the last 7 days, and those with a price of yours. A price of yours applies from the day you choose.
        {downloadEnabled ? 'Public prices are updated daily from models.dev.' : 'Public prices are those shipped with this version.'}
      </CardDescription>
    </CardHeader>
    <CardContent>
      {#if loading}
        <PageSkeleton label="Loading prices" rows={4} rowClass="h-40 md:h-16" />
      {:else if error}
        <EmptyState variant="error" title="Could not load the prices" description={error}>
          {#snippet actions()}
            <Button variant="outline" size="sm" onclick={() => orgId && load(orgId)}>Retry</Button>
          {/snippet}
        </EmptyState>
      {:else if models.length === 0}
        <EmptyState
          variant="setup"
          title="No models seen"
          description="A model shows here when spans carry gen_ai.request.model or gen_ai.response.model."
        />
      {:else if $isMobile}
        <ul class="space-y-3">
          {#each models as row (JSON.stringify([row.provider, row.model]))}
            <li class="space-y-2 rounded-lg border p-3" data-testid="price-{row.model}">
              <div>
                <span class="block break-words font-mono text-sm [overflow-wrap:anywhere]">{row.model}</span>
                <span class="block text-xs text-muted-foreground">
                  {row.provider || 'no provider'} · {fmt(row.calls)} {row.calls === 1 ? 'call' : 'calls'} in 7 days
                </span>
              </div>
              <dl class="grid grid-cols-2 gap-x-3 gap-y-1 text-sm tabular-nums">
                {#each COLUMNS as [key, label] (key)}
                  <div>
                    <dt class="text-xs text-muted-foreground">{label}</dt>
                    <dd>{@render amounts(row, key)}</dd>
                  </div>
                {/each}
              </dl>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>{@render source(row)}</div>
                {#if canEdit}<div class="flex items-center gap-1">{@render actions(row)}</div>{/if}
              </div>
            </li>
          {/each}
        </ul>
      {:else}
        <div class="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead class="text-right">Calls, 7 days</TableHead>
                {#each COLUMNS as [key, label] (key)}
                  <TableHead class="text-right">{label}</TableHead>
                {/each}
                <TableHead>Source</TableHead>
                {#if canEdit}<TableHead><span class="sr-only">Actions</span></TableHead>{/if}
              </TableRow>
            </TableHeader>
            <TableBody>
              {#each models as row (JSON.stringify([row.provider, row.model]))}
                <TableRow data-testid="price-{row.model}">
                  <TableCell>
                    <span class="block break-all font-mono text-xs">{row.model}</span>
                    <span class="block text-xs text-muted-foreground">{row.provider || 'no provider'}</span>
                  </TableCell>
                  <TableCell class="text-right tabular-nums">{fmt(row.calls)}</TableCell>
                  {#each COLUMNS as [key] (key)}
                    <TableCell class="whitespace-nowrap text-right tabular-nums">
                      {@render amounts(row, key)}
                    </TableCell>
                  {/each}
                  <TableCell>
                    {@render source(row)}
                  </TableCell>
                  {#if canEdit}
                    <TableCell class="whitespace-nowrap text-right">
                      {@render actions(row)}
                    </TableCell>
                  {/if}
                </TableRow>
              {/each}
            </TableBody>
          </Table>
        </div>
      {/if}
    </CardContent>
  </Card>
</div>

{#snippet fieldError(id: string)}
  {#if attempted && fieldErrors[id]}
    <p id="{id}-error" class="text-xs text-destructive-text">{fieldErrors[id]}</p>
  {/if}
{/snippet}

<Dialog bind:open={dialogOpen}>
  <DialogContent class="max-h-[90vh] overflow-y-auto">
    <DialogHeader>
      <DialogTitle>{adding ? 'Add model' : `Price of ${model}`}</DialogTitle>
      <DialogDescription>US dollars per million tokens. An empty cache price costs as input.</DialogDescription>
    </DialogHeader>
    <form
      class="space-y-4"
      novalidate
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {#if adding}
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1.5">
            <Label for="price-provider">Provider</Label>
            <Input id="price-provider" bind:value={provider} maxlength={200} placeholder="openai" />
          </div>
          <div class="space-y-1.5">
            <Label for="price-model">Model</Label>
            <Input id="price-model" bind:value={model} maxlength={200} aria-invalid={attempted && !!fieldErrors['price-model']} aria-describedby={attempted && fieldErrors['price-model'] ? `${'price-model'}-error` : undefined} />
                {@render fieldError('price-model')}
          </div>
        </div>
      {/if}
      <div class="space-y-1.5">
        <Label for="price-from">Applies from</Label>
        <Input id="price-from" type="date" bind:value={validFrom} aria-invalid={attempted && !!fieldErrors['price-from']} aria-describedby={attempted && fieldErrors['price-from'] ? `${'price-from'}-error` : undefined} />
                {@render fieldError('price-from')}
      </div>
      {#each tiers as t, i (i)}
        <fieldset class="space-y-3 {i > 0 ? 'rounded-md border p-3' : ''}">
          {#if i > 0}
            <div class="flex items-end gap-2">
              <div class="flex-1 space-y-1.5">
                <Label for="price-{i}-min">Above this many input tokens</Label>
                <Input id="price-{i}-min" inputmode="numeric" bind:value={t.minInput} aria-invalid={attempted && !!fieldErrors[`price-${i}-min`]} aria-describedby={attempted && fieldErrors[`price-${i}-min`] ? `${`price-${i}-min`}-error` : undefined} />
                {@render fieldError(`price-${i}-min`)}
              </div>
              <Button variant="ghost" size="icon" aria-label="Remove context tier" onclick={() => (tiers = tiers.filter((_, j) => j !== i))}>
                <Trash2 class="size-4" aria-hidden="true" />
              </Button>
            </div>
          {/if}
          <div class="grid grid-cols-2 gap-3">
            {#each COLUMNS as [key, label] (key)}
              <div class="space-y-1.5">
                <Label for="price-{i}-{key}">{label}</Label>
                <Input id="price-{i}-{key}" inputmode="decimal" bind:value={t[key]} aria-invalid={attempted && !!fieldErrors[`price-${i}-${key}`]} aria-describedby={attempted && fieldErrors[`price-${i}-${key}`] ? `${`price-${i}-${key}`}-error` : undefined} />
                {@render fieldError(`price-${i}-${key}`)}
              </div>
            {/each}
          </div>
        </fieldset>
      {/each}
      {#if tiers.length < 8}
        <Button variant="outline" size="sm" onclick={() => (tiers = [...tiers, emptyTier()])}>Add context tier</Button>
      {/if}
      <DialogFooter>
        <Button variant="outline" onclick={() => (dialogOpen = false)}>Cancel</Button>
        <Button type="submit" disabled={saving}>{saving ? 'Saving' : 'Save'}</Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>

<ConfirmDialog
  bind:open={removeOpen}
  title="Remove your price"
  description="Every price you set for {removing?.model ?? ''} is removed and the public one applies again, also to past calls."
  confirmLabel="Remove price"
  busy={removeBusy}
  onConfirm={remove}
/>
