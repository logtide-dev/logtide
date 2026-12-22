<script lang="ts">
  import { tick } from 'svelte';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { aiPricesAPI, type ModelPrice, type PriceTier } from '$lib/api/ai-prices';
  import { formatUsd } from '$lib/components/traces/cost';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Badge } from '$lib/components/ui/badge';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '$lib/components/ui/table';
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import IconTip from '$lib/components/app/IconTip.svelte';
  import Info from '@lucide/svelte/icons/info';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import { isMobile } from '$lib/stores/media-query';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import MoreActions from '$lib/components/app/MoreActions.svelte';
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

  // Calls carry these exactly as the traces send them, so they are offered rather than typed from memory.
  const seen = $derived(models.filter((m) => m.calls > 0 || m.custom));
  const unique = (values: string[]) => [...new Set(values.filter((v) => v !== ''))].sort((a, b) => a.localeCompare(b));
  const providerChoices = $derived(unique(seen.map((m) => m.provider)));
  const modelChoices = $derived(unique(seen.filter((m) => !provider.trim() || m.provider === provider.trim()).map((m) => m.model)));

  /** A model only one provider is seen to run brings its provider along. */
  function fillProvider() {
    if (provider.trim()) return;
    const of = seen.filter((m) => m.model === model.trim());
    if (of.length === 1) provider = of[0].provider;
  }

  /** The price applied today to what the form is about, when there is one. */
  const current = $derived(
    models.find((m) => m.provider === provider.trim() && m.model === model.trim())?.price ?? null,
  );

  const EXAMPLE_INPUT = 10_000;
  const EXAMPLE_OUTPUT = 1_000;
  /** What a call of this size costs with what is typed; null until the prices it needs are there. */
  const example = $derived.by((): string | null => {
    // The tier a call of this size falls in: the highest one it goes past.
    let applies = tiers[0];
    let from = 0;
    for (const t of tiers.slice(1)) {
      const min = Number(t.minInput);
      if (/^[1-9]\d*$/.test(String(t.minInput).trim()) && min < EXAMPLE_INPUT && min > from) [applies, from] = [t, min];
    }
    const input = amount(applies.input);
    const output = amount(applies.output);
    if (input === null || output === null || Number.isNaN(input) || Number.isNaN(output)) return null;
    return formatUsd((EXAMPLE_INPUT * input + EXAMPLE_OUTPUT * output) / 1_000_000);
  });

  const NAME_HELP = 'Pick a model seen in your traces, or type it exactly as your traces send it. With no provider, the price applies to this model from any provider.';
  const DATE_HELP = 'A trailing date in a name is a version. A price for gpt-4o also covers gpt-4o-2024-08-06; a price for a dated name covers only that version.';

  const PRICE_HELP = {
    input: 'What you send: instructions, history, documents.',
    output: 'What the model writes back.',
    cacheRead: "Input reused from the provider's cache. Empty: costs as input.",
    cacheWrite: "Input saved to the provider's cache. Empty: costs as input.",
  } as const;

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
    const year = Number(validFrom.slice(0, 4));
    const lastYear = new Date().getUTCFullYear() + 5;
    if (!validFrom) errors['price-from'] = 'Choose the day the price applies from';
    else if (year < 2000 || year > lastYear) errors['price-from'] = `Choose a year from 2000 to ${lastYear}`;
    const sizes = new Set<number>();
    for (const [i, form] of tiers.entries()) {
      if (i > 0 && !/^[1-9]\d*$/.test(String(form.minInput).trim())) {
        errors[`price-${i}-min`] = 'Enter a whole number of tokens, without separators';
      } else if (i > 0) {
        const size = Number(form.minInput);
        if (sizes.has(size)) errors[`price-${i}-min`] = 'Another tier already starts at this size';
        sizes.add(size);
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
  {#if !row.price}
    <Button variant="outline" size="sm" aria-label="Set price for {row.model}" onclick={() => open(row)}>Set price</Button>
  {/if}
  <MoreActions
    row
    label="Actions for {row.model}"
    actions={[
      ...(row.price ? [{ label: 'Edit price', icon: Pencil, onSelect: () => open(row) }] : []),
      ...(row.custom
        ? [
            {
              label: 'Remove your price',
              icon: RotateCcw,
              destructive: true,
              onSelect: () => {
                removing = row;
                removeOpen = true;
              },
            },
          ]
        : []),
    ]}
  />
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

{#snippet priceFields(t: TierForm, i: number)}
  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
    {#each COLUMNS as [key, label] (key)}
      {@const id = `price-${i}-${key}`}
      <div class="space-y-1.5">
        <Label for={id}>{label}</Label>
        <div class="relative">
          <span class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground" aria-hidden="true">$</span>
          <Input
            {id}
            class="pl-7"
            inputmode="decimal"
            placeholder={key === 'input' || key === 'output' ? '0.00' : 'as input'}
            bind:value={t[key]}
            aria-invalid={attempted && !!fieldErrors[id]}
            aria-describedby={attempted && fieldErrors[id] ? `${id}-error` : `${id}-help`}
          />
        </div>
        {@render fieldError(id)}
        <p id="{id}-help" class="text-xs text-muted-foreground">{PRICE_HELP[key]}</p>
      </div>
    {/each}
  </div>
{/snippet}

<Dialog bind:open={dialogOpen}>
  <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-xl">
    <DialogHeader>
      <DialogTitle>{adding ? 'Add model' : `Price of ${model}`}</DialogTitle>
      <DialogDescription>
        Your price is used to work out what the calls to this model cost in your traces.
      </DialogDescription>
    </DialogHeader>
    <form
      class="space-y-4"
      novalidate
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <fieldset class="space-y-3">
        <legend class="sr-only">Model</legend>
        {#if adding}
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div class="space-y-1.5">
              <Label for="price-provider">Provider</Label>
              <Input id="price-provider" list="price-providers" autocomplete="off" bind:value={provider} maxlength={200} placeholder="e.g. openai" />
              <datalist id="price-providers">
                {#each providerChoices as choice (choice)}<option value={choice}></option>{/each}
              </datalist>
            </div>
            <div class="space-y-1.5">
              <Label for="price-model">Model</Label>
              <Input
                id="price-model"
                list="price-models"
                autocomplete="off"
                bind:value={model}
                oninput={fillProvider}
                maxlength={200}
                placeholder="e.g. gpt-4o"
                aria-invalid={attempted && !!fieldErrors['price-model']}
                aria-describedby={attempted && fieldErrors['price-model'] ? 'price-model-error' : undefined}
              />
              <datalist id="price-models">
                {#each modelChoices as choice (choice)}<option value={choice}></option>{/each}
              </datalist>
              {@render fieldError('price-model')}
            </div>
          </div>
        {:else}
          <p class="text-sm">
            <span class="break-all font-mono">{model}</span>
            <span class="text-muted-foreground">from {provider || 'no provider'}</span>
          </p>
        {/if}
        <div class="flex items-center gap-1 text-xs text-muted-foreground">
          <p>{adding ? 'Type names as your traces send them.' : 'A dated name is a version of its own.'}</p>
          <IconTip label={adding ? `${NAME_HELP} ${DATE_HELP}` : DATE_HELP}>
            {#snippet trigger({ props })}
              <button {...props} type="button" class="shrink-0 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:p-2" aria-label="About model names">
                <Info class="size-3.5" aria-hidden="true" />
              </button>
            {/snippet}
          </IconTip>
        </div>
        {#if !adding || current}
          <p class="rounded-md border bg-muted/40 px-3 py-2 text-xs" data-testid="price-current">
            {#if !current}
              This model has no price yet.
            {:else if current.source === 'organization'}
              The price applied now is yours, from {current.validFrom}. Saving replaces it from the day below; on that same day it is overwritten.
            {:else}
              The price applied now is {current.source === 'bundled' ? 'the one included with LogTide' : 'the public one, downloaded from models.dev'}.
              Saving replaces it with yours from the day below, and public updates no longer change it.
            {/if}
          </p>
        {/if}
      </fieldset>

      <fieldset class="space-y-3">
        <legend class="mb-2 text-sm font-semibold">Prices, <span class="font-normal text-muted-foreground">US dollars per 1M tokens</span></legend>
        <div class="space-y-1.5">
          <Label for="price-from">Applies from</Label>
          <Input
            id="price-from"
            type="date"
            class="sm:max-w-48"
            bind:value={validFrom}
            aria-invalid={attempted && !!fieldErrors['price-from']}
            aria-describedby={attempted && fieldErrors['price-from'] ? 'price-from-error' : 'price-from-help'}
          />
          {@render fieldError('price-from')}
          <p id="price-from-help" class="text-xs text-muted-foreground">
            Calls from this day (UTC) on use this price. Earlier calls keep their cost. If the model never had a price, earlier calls use this one too.
          </p>
        </div>
        {@render priceFields(tiers[0], 0)}
        <p class="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="price-example">
          {#if example}
            Example: <span class="font-medium text-foreground">A call with {fmt(EXAMPLE_INPUT)} input and {fmt(EXAMPLE_OUTPUT)} output tokens costs {example}</span>
          {:else}
            Enter the input and output prices to see what a call would cost.
          {/if}
        </p>
      </fieldset>

      <fieldset class="space-y-3">
        <legend class="mb-2 text-sm font-semibold">Long context <span class="font-normal text-muted-foreground">(optional)</span></legend>
        <details class="text-xs text-muted-foreground">
          <summary class="cursor-pointer rounded-sm text-primary-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">What is a context tier?</summary>
          <p class="mt-2">
            Some providers charge more for long prompts. A tier is a second set of prices for calls above a number of input tokens,
            and it applies to the whole call. For example, with a tier above 200,000 tokens, a call with 250,000 input tokens is
            costed entirely at the tier prices; one with 200,000 or fewer uses the prices above.
          </p>
        </details>
        {#each tiers.slice(1) as t, j (j)}
          {@const i = j + 1}
          <div class="space-y-3 rounded-md border p-3">
            <div class="flex items-start gap-2">
              <div class="flex-1 space-y-1.5">
                <Label for="price-{i}-min">Above this many input tokens</Label>
                <Input
                  id="price-{i}-min"
                  inputmode="numeric"
                  placeholder="e.g. 200000"
                  bind:value={t.minInput}
                  aria-invalid={attempted && !!fieldErrors[`price-${i}-min`]}
                  aria-describedby={attempted && fieldErrors[`price-${i}-min`] ? `price-${i}-min-error` : undefined}
                />
                {@render fieldError(`price-${i}-min`)}
              </div>
              <Button variant="ghost" size="icon" class="mt-6" aria-label="Remove context tier" onclick={() => (tiers = tiers.filter((_, k) => k !== i))}>
                <Trash2 class="size-4" aria-hidden="true" />
              </Button>
            </div>
            {@render priceFields(t, i)}
          </div>
        {/each}
        {#if tiers.length < 8}
          <Button variant="outline" size="sm" onclick={() => (tiers = [...tiers, emptyTier()])}>Add context tier</Button>
        {/if}
      </fieldset>

      <!-- Stays in view while the form scrolls under it. -->
      <DialogFooter class="sticky -bottom-6 -mx-6 -mb-6 gap-2 border-t bg-background px-6 py-3">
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
