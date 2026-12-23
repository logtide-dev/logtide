<script lang="ts">
  import { untrack } from 'svelte';
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Textarea from '$lib/components/ui/textarea/textarea.svelte';
  import Spinner from './Spinner.svelte';
  import { parseOrigins } from '$lib/utils/origins';
  import type { ApiKey, ApiKeyPatch } from '$lib/api/api-keys';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    /** The key being edited; the dialog is open while there is one. */
    apiKey: ApiKey | null;
    /** Only what was changed, with the values the dialog opened with. */
    onSubmit: (patch: ApiKeyPatch & { expected: ApiKeyPatch }) => Promise<void>;
    onClose: () => void;
  }

  let { apiKey, onSubmit, onClose }: Props = $props();

  let name = $state('');
  let originsRaw = $state('');
  let submitting = $state(false);
  let error = $state('');

  $effect(() => {
    const key = apiKey;
    untrack(() => {
      name = key?.name ?? '';
      originsRaw = key?.allowedOrigins?.join('\n') ?? '';
      error = '';
    });
  });

  const opensUp = $derived(!!apiKey?.allowedOrigins?.length && parseOrigins(originsRaw) === null);

  /** The fields edited here; the others are not written, so a change made elsewhere stays. */
  function changes(key: ApiKey): ApiKeyPatch {
    const before = parseOrigins(key.allowedOrigins?.join('\n') ?? '');
    const after = parseOrigins(originsRaw);
    return {
      ...(name.trim() !== key.name && { name: name.trim() }),
      ...(JSON.stringify(after) !== JSON.stringify(before) && { allowedOrigins: after }),
    };
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    if (submitting || !name.trim() || !apiKey) return;
    const patch = changes(apiKey);
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    submitting = true;
    error = '';
    try {
      await onSubmit({
        ...patch,
        expected: {
          name: apiKey.name,
          allowedOrigins: apiKey.allowedOrigins?.length ? apiKey.allowedOrigins : null,
        },
      });
      onClose();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not update the API key';
    } finally {
      submitting = false;
    }
  }
</script>

<Dialog open={apiKey !== null} onOpenChange={(open) => !open && onClose()}>
  <DialogContent class="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
    <DialogHeader>
      <DialogTitle>Edit API key</DialogTitle>
      <DialogDescription>
        The key itself stays the same, so nothing that uses it needs updating.
      </DialogDescription>
    </DialogHeader>

    <form onsubmit={handleSubmit} class="space-y-4 py-4">
      <div class="space-y-2">
        <Label for="edit-api-key-name">API key name</Label>
        <Input id="edit-api-key-name" type="text" bind:value={name} disabled={submitting} required maxlength={100} />
      </div>

      <p class="text-sm text-muted-foreground">
        Type: <span class="font-medium text-foreground">{apiKey?.type === 'full' ? 'Full access' : 'Write-only'}</span>.
        The type cannot be changed: create a new key for a different one.
      </p>

      <div class="space-y-2">
        <Label for="edit-api-key-origins">
          Allowed origins and IPs
          <span class="text-muted-foreground font-normal">(optional)</span>
        </Label>
        <Textarea id="edit-api-key-origins" bind:value={originsRaw} disabled={submitting} rows={3} />
        <p class="text-xs text-muted-foreground">
          One per line or comma-separated. Leave empty for no restriction. Applies from the next request.
        </p>
        {#if opensUp}
          <p class="text-sm text-warning-text" role="status">
            With the list empty, this key is accepted from any origin or IP.
          </p>
        {/if}
      </div>

      {#if error}
        <Notice tone="danger" compact text={error} />
      {/if}

      <DialogFooter>
        <Button type="button" variant="outline" onclick={onClose} disabled={submitting}>Cancel</Button>
        <Button type="submit" disabled={submitting || !name.trim()} class="gap-2">
          {#if submitting}<Spinner size="sm" />{/if}
          Save changes
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>
