<!-- Which rules count for one article: confirm the suggested ones, remove, add by hand. Members only read. -->
<script lang="ts">
  import type { ComplianceControl, ComplianceRule } from '@logtide/shared';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { stateLabel } from '../rules/rule-states';
  import { confirmedRules, plural, suggestedRules } from './report-model';

  type Tag = { ruleId: string; control: string };

  interface Props {
    /** Null keeps it closed. */
    control: ComplianceControl | null;
    /** Every rule that can be added. */
    rules: Array<{ id: string; title: string }>;
    canManage: boolean;
    saving: boolean;
    onDecide: (tags: Tag[], status: 'confirmed' | 'dismissed') => Promise<void>;
    onClose: () => void;
  }

  let { control, rules, canManage, saving, onDecide, onClose }: Props = $props();

  const SHOWN = 20;
  let showAll = $state(false);
  let search = $state('');
  let body = $state<HTMLElement | null>(null);

  const suggested = $derived(control ? suggestedRules(control) : []);
  const confirmed = $derived(control ? confirmedRules(control) : []);
  const found = $derived.by(() => {
    const text = search.trim().toLowerCase();
    if (!text || !control) return [];
    const there = new Set(control.rules.map((r) => r.ruleId));
    return rules.filter((r) => !there.has(r.id) && r.title.toLowerCase().includes(text));
  });

  const id = $derived(control?.id);
  // The same article comes back as a new object after each change: what was typed stays.
  $effect(() => {
    void id;
    showAll = false;
    search = '';
  });

  async function decide(ruleIds: string[], status: 'confirmed' | 'dismissed') {
    if (!control) return;
    const article = control.id;
    await onDecide(ruleIds.map((ruleId) => ({ ruleId, control: article })), status);
    // The button that was pressed is gone with its row: the focus stays in the dialog.
    if (!body?.contains(document.activeElement)) body?.focus();
  }

  const origin = (rule: ComplianceRule) =>
    rule.status === 'proposed' ? 'Suggested from its ATT&CK techniques' : rule.origin === 'pack' ? 'Tagged by its pack' : 'Confirmed by an owner or admin';
</script>

{#snippet list(items: ComplianceRule[], suggestions: boolean)}
  <ul class="divide-y divide-border rounded-md border bg-card">
    {#each showAll ? items : items.slice(0, SHOWN) as rule (rule.ruleId)}
      <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
        <div class="min-w-0 flex-1 basis-48">
          <a class="break-words hover:underline" href="/dashboard/security/rules/{rule.ruleId}">{rule.title}</a>
          <span class="block text-xs text-muted-foreground">{stateLabel(rule.state)}. {origin(rule)}.</span>
        </div>
        {#if canManage}
          {#if suggestions}
            <Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={saving} onclick={() => decide([rule.ruleId], 'confirmed')}>
              Confirm{' '}<span class="sr-only">{rule.title}</span>
            </Button>
          {/if}
          <Button variant="ghost" size="sm" class="h-8 max-md:h-11" disabled={saving} onclick={() => decide([rule.ruleId], 'dismissed')}>
            Remove{' '}<span class="sr-only">{rule.title}</span>
          </Button>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<Dialog.Root open={!!control} onOpenChange={(open) => !open && onClose()}>
  <Dialog.Content class="max-h-[85vh] max-w-2xl overflow-y-auto">
    {#if control}
      <Dialog.Header>
        <Dialog.Title>Rules for {control.id}</Dialog.Title>
        <Dialog.Description>
          {control.description}. What confirmed rules find is counted in the report.
          {#if !canManage}Only owners and admins can change this.{/if}
        </Dialog.Description>
      </Dialog.Header>

      <div bind:this={body} tabindex="-1" class="min-w-0 space-y-5 focus:outline-none" aria-busy={saving}>
        {#if suggested.length > 0}
          <section class="space-y-2" aria-labelledby="suggested-rules">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h3 id="suggested-rules" class="text-sm font-semibold">{plural(suggested.length, 'suggested rule', 'suggested rules')}</h3>
              {#if canManage && suggested.length > 1}
                <Button size="sm" class="h-8 max-md:h-11" disabled={saving} onclick={() => decide(suggested.map((r) => r.ruleId), 'confirmed')}>
                  Confirm all {suggested.length.toLocaleString('en-US')}
                </Button>
              {/if}
            </div>
            <p class="text-sm text-muted-foreground">They are not counted until somebody confirms them.</p>
            {@render list(suggested, true)}
          </section>
        {/if}

        <section class="space-y-2" aria-labelledby="confirmed-rules">
          <h3 id="confirmed-rules" class="text-sm font-semibold">{plural(confirmed.length, 'confirmed rule', 'confirmed rules')}</h3>
          {#if confirmed.length > 0}
            {@render list(confirmed, false)}
          {:else}
            <p class="text-sm text-muted-foreground">No rule is confirmed for this yet.</p>
          {/if}
        </section>

        {#if Math.max(suggested.length, confirmed.length) > SHOWN}
          <button type="button" class="text-sm text-primary-text hover:underline max-md:min-h-11" aria-expanded={showAll} onclick={() => (showAll = !showAll)}>
            {showAll ? 'Show fewer' : `Show all ${control.rules.length.toLocaleString('en-US')} rules`}
          </button>
        {/if}

        {#if canManage}
          <section class="space-y-2" aria-labelledby="add-rule">
            <h3 id="add-rule" class="text-sm font-semibold">Add a rule</h3>
            <Input type="search" class="max-md:h-11" aria-label="Search rules to add" placeholder="Type part of its name" bind:value={search} />
            {#if found.length > 0}
              <ul class="divide-y divide-border rounded-md border bg-card">
                {#each found.slice(0, SHOWN) as rule (rule.id)}
                  <li class="flex items-center gap-3 px-3 py-1.5 text-sm">
                    <span class="min-w-0 flex-1 break-words">{rule.title}</span>
                    <Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={saving} onclick={() => decide([rule.id], 'confirmed')}>
                      Add{' '}<span class="sr-only">{rule.title}</span>
                    </Button>
                  </li>
                {/each}
              </ul>
            {/if}
            <p class="text-xs text-muted-foreground" role="status">
              {#if search.trim() && found.length === 0}
                No other rule has that name.
              {:else if found.length > SHOWN}
                Type more to see the rest of the {found.length.toLocaleString('en-US')} rules.
              {/if}
            </p>
          </section>
        {/if}
      </div>
    {/if}
  </Dialog.Content>
</Dialog.Root>
