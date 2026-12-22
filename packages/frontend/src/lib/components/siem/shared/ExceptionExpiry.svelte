<script lang="ts">
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { DEFAULT_EXPIRY, EXPIRY_OPTIONS, expiryIsValid, type ExpiryChoice } from './exception-expiry';

  interface Props {
    choice: ExpiryChoice;
    date: string;
    label?: string;
  }

  let { choice = $bindable(DEFAULT_EXPIRY), date = $bindable(''), label = 'Expires' }: Props = $props();
  const uid = $props.id();
</script>

<div class="space-y-1">
  <Label for="{uid}-expires">{label}</Label>
  <div class="flex flex-wrap items-center gap-2">
    <SelectField
      id="{uid}-expires"
      aria-label={label}
      class="h-10 w-48"
      value={choice}
      onValueChange={(v) => (choice = v as ExpiryChoice)}
      options={EXPIRY_OPTIONS}
    />
    {#if choice === 'date'}
      <Input type="datetime-local" class="w-auto" aria-label="Expiry date" bind:value={date} />
    {/if}
  </div>
  {#if choice === 'never'}
    <p role="status" class="text-sm text-muted-foreground">
      What it skips leaves no detection until somebody deletes the exception, also if an attacker uses it later.
    </p>
  {:else if choice === 'date' && date && !expiryIsValid(choice, date)}
    <p role="alert" class="text-sm text-destructive-text">Choose a moment in the future.</p>
  {/if}
</div>
