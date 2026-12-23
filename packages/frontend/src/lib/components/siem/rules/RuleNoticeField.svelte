<script lang="ts">
  import { DEFAULT_NOTICE_COOLDOWN_SECONDS, type SigmaRuleNotices } from '@logtide/shared';
  import { sigmaAPI } from '$lib/api/sigma';
  import { toastStore } from '$lib/stores/toast';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';

  interface Props {
    ruleId: string;
    organizationId: string;
    notices: SigmaRuleNotices;
    canManage: boolean;
    onSaved: (cooldownSeconds: number | null) => void;
  }

  let { ruleId, organizationId, notices, canManage, onSaved }: Props = $props();

  const uid = $props.id();
  const CHOICES = [60, 900, 1800, 3600, 14_400, 86_400];
  let saving = $state(false);
  // The field keeps what was picked: a failed save draws it again with the stored value.
  let failures = $state(0);

  function duration(seconds: number): string {
    if (seconds === 0) return 'No minimum';
    const [value, unit] =
      seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
    return `${value} ${unit}${value === 1 ? '' : 's'}`;
  }

  const defaultLabel = `Default (${duration(DEFAULT_NOTICE_COOLDOWN_SECONDS)})`;
  const options = $derived([
    { value: '', label: defaultLabel },
    // A value set through the API may not be one of the usual ones.
    ...[...new Set([0, ...CHOICES, ...(notices.cooldownSeconds === null ? [] : [notices.cooldownSeconds])])]
      .sort((a, b) => a - b)
      .map((seconds) => ({ value: String(seconds), label: duration(seconds) })),
  ]);

  async function save(value: string) {
    const seconds = value === '' ? null : Number(value);
    if (seconds === notices.cooldownSeconds) return;
    saving = true;
    try {
      await sigmaAPI.updateRule(ruleId, { organizationId, noticeCooldownSeconds: seconds });
      onSaved(seconds);
      toastStore.success('Time between notices saved');
    } catch (e) {
      failures++;
      toastStore.error(e instanceof Error ? e.message : 'Could not save the time between notices');
    } finally {
      saving = false;
    }
  }
</script>

<div class="space-y-1 text-sm">
  {#if canManage}
    <Label for="{uid}-cooldown" class="sr-only">Time between notices</Label>
    {#key failures}
      <SelectField
        id="{uid}-cooldown"
        class="h-9 w-full max-w-xs max-md:h-11"
        aria-describedby="{uid}-help"
        value={notices.cooldownSeconds === null ? '' : String(notices.cooldownSeconds)}
        disabled={saving}
        {options}
        onValueChange={(v) => save(v)}
      />
    {/key}
  {:else}
    <p>
      {notices.cooldownSeconds === null ? defaultLabel : duration(notices.cooldownSeconds)}
    </p>
  {/if}
  <p id="{uid}-help" class="max-w-2xl text-muted-foreground">
    This rule sends one notice at most in this time. Matches are recorded anyway, and a new critical incident is always
    told.
  </p>
  {#if notices.held > 0}
    <p>
      {notices.held.toLocaleString('en-US')}
      {notices.held === 1 ? 'notice' : 'notices'} held back since the last one{#if notices.lastHeldAt}, the latest
        <Timestamp value={notices.lastHeldAt} relative />{/if}. The next notice will say so.
    </p>
  {/if}
</div>
