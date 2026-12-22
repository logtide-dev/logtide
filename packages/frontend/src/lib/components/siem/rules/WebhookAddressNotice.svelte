<script lang="ts">
  import type { SigmaRuleDetail } from '@logtide/shared';
  import { sigmaTuningAPI } from '$lib/api/sigma-tuning';
  import { toastStore } from '$lib/stores/toast';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import Spinner from '$lib/components/Spinner.svelte';

  interface Props {
    rule: Pick<SigmaRuleDetail, 'id' | 'organizationId' | 'webhookUrl' | 'sameWebhookRules'>;
    canManage: boolean;
    onConverted: (rule: SigmaRuleDetail) => void;
  }

  let { rule, canManage, onConverted }: Props = $props();

  let all = $state(true);
  let saving = $state(false);

  const others = $derived(rule.sameWebhookRules ?? 0);
  // The rest of the address is often a secret.
  const host = $derived.by(() => {
    try {
      return new URL(rule.webhookUrl ?? '').host;
    } catch {
      return '';
    }
  });

  async function convert() {
    saving = true;
    try {
      const res = await sigmaTuningAPI.webhookToChannel(rule.id, rule.organizationId, others > 0 && all);
      toastStore.success(
        res.rules > 1
          ? `${res.rules.toLocaleString('en-US')} rules now notify ${res.channel.name}`
          : `The rule now notifies ${res.channel.name}`,
      );
      onConverted(res.rule);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not make a channel of the address');
    } finally {
      saving = false;
    }
  }
</script>

<div class="max-w-3xl space-y-3 rounded-md border border-warning/50 bg-warning/10 px-3 py-3 text-sm">
  <div class="space-y-1">
    <h3 class="font-semibold">Webhook address without effect</h3>
    <p>
      An earlier version stored a webhook address{#if host}{' '}(<span class="break-all font-mono">{host}</span>){/if} on this rule. LogTide never calls it.
    </p>
    {#if canManage}
      <p>
        Make a notification channel of it to use it. The rule keeps the channels it notifies now. If it only emails the
        owners and admins today, it will notify the new channel instead.
      </p>
    {:else}
      <p>An owner or admin can make a notification channel of it.</p>
    {/if}
  </div>
  {#if canManage}
    {#if others > 0}
      <label class="flex items-center gap-2">
        <Checkbox checked={all} onCheckedChange={(v) => (all = v === true)} />
        Also for the {others === 1 ? 'other rule' : `${others.toLocaleString('en-US')} other rules`} with this address
      </label>
    {/if}
    <Button variant="outline" onclick={convert} disabled={saving}>
      {#if saving}<Spinner size="sm" />{/if}
      Make a channel of it
    </Button>
  {/if}
</div>
