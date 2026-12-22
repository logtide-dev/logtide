<script lang="ts">
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import type { Receiver, ReceiverTestInput, ReceiverTestResult } from '$lib/api/receivers';
  import ReceiverOptions from './ReceiverOptions.svelte';
  import type { ReceiverChoices } from './options';

  interface Props {
    receiver: Receiver | null;
    onSave: (id: string, patch: { incidentSettings?: ReceiverChoices['incidentSettings']; minLevel?: number | null }) => Promise<void>;
    onTest?: (input: ReceiverTestInput) => Promise<ReceiverTestResult>;
    onClose: () => void;
  }

  let { receiver, onSave, onTest, onClose }: Props = $props();

  let choices = $state<ReceiverChoices>();
  let saving = $state(false);
  let error = $state('');

  async function handleSubmit(e: Event) {
    e.preventDefault();
    if (!receiver || !choices) return;
    saving = true;
    error = '';
    try {
      await onSave(
        receiver.id,
        receiver.adapterType === 'wazuh' ? { minLevel: choices.minLevel } : { incidentSettings: choices.incidentSettings }
      );
      close();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not update the receiver';
    } finally {
      saving = false;
    }
  }

  function close() {
    error = '';
    onClose();
  }
</script>

<Dialog bind:open={() => receiver !== null, (open) => { if (!open) close(); }}>
  <DialogContent class="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
    <DialogHeader>
      <DialogTitle>Edit receiver</DialogTitle>
      <DialogDescription>What {receiver?.name} creates from the messages it receives.</DialogDescription>
    </DialogHeader>
    {#if receiver}
      <form onsubmit={handleSubmit} class="space-y-4 py-4">
        {#key receiver.id}
          <ReceiverOptions
            adapterType={receiver.adapterType}
            name={receiver.name}
            fieldMapping={receiver.fieldMapping}
            current={{ incidentSettings: receiver.incidentSettings, minLevel: receiver.minLevel }}
            {onTest}
            disabled={saving}
            bind:choices
          />
        {/key}
        {#if error}
          <div class="text-sm text-destructive-text bg-destructive/10 p-3 rounded-md">{error}</div>
        {/if}
        <DialogFooter>
          <Button type="button" variant="outline" onclick={close} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving || !choices || choices.incomplete}>
            {saving ? 'Saving...' : 'Save'}
          </Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>
