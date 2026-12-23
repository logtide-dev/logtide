<script lang="ts">
  import { integrationsAPI, type Integration, type TrackerCredentials, type TrackerProvider } from '$lib/api/integrations';
  import { toastStore } from '$lib/stores/toast';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import { PROVIDERS } from './providers';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    open: boolean;
    organizationId: string;
    /** Set to connect an existing integration again. */
    integration?: Integration | null;
    onSaved: () => void;
  }

  let { open = $bindable(), organizationId, integration = null, onSaved }: Props = $props();

  const providerOptions = Object.entries(PROVIDERS).map(([value, info]) => ({ value, label: info.label }));

  let provider = $state<TrackerProvider>('github');
  let name = $state('');
  let values = $state<TrackerCredentials>({});
  let submitting = $state(false);
  let error = $state('');

  const info = $derived(PROVIDERS[integration?.provider ?? provider]!);
  const fields = $derived(info.fields.filter((f) => !integration || !f.fixed));
  const complete = $derived(
    (integration || name.trim()) && fields.every((f) => (values[f.key] ?? '').trim() || (integration && !f.secret))
  );

  // The form, and the token in it, never outlive the dialog.
  $effect(() => {
    if (open) {
      values = integration?.email ? { email: integration.email } : {};
      name = '';
      error = '';
    } else {
      values = {};
    }
  });

  async function submit(e: Event) {
    e.preventDefault();
    if (!complete || submitting) return;
    submitting = true;
    error = '';
    try {
      if (integration) {
        await integrationsAPI.update(organizationId, integration.id, { credentials: values });
        toastStore.success('Integration reconnected');
      } else {
        await integrationsAPI.create(organizationId, name.trim(), { provider, ...values });
        toastStore.success('Integration connected');
      }
      open = false;
      onSaved();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not connect the tracker';
    } finally {
      submitting = false;
    }
  }
</script>

<Dialog bind:open>
  <DialogContent class="sm:max-w-[520px]">
    <DialogHeader>
      <DialogTitle>{integration ? `Reconnect ${integration.name}` : 'Connect a tracker'}</DialogTitle>
      <DialogDescription>{info.help}</DialogDescription>
    </DialogHeader>

    <form onsubmit={submit} class="space-y-4">
      {#if !integration}
        <div class="space-y-2">
          <Label for="integration-provider">Tracker</Label>
          <SelectField
            id="integration-provider"
            bind:value={provider}
            options={providerOptions}
            disabled={submitting}
            onValueChange={() => (values = {})}
          />
        </div>
        <div class="space-y-2">
          <Label for="integration-name">Name</Label>
          <Input id="integration-name" bind:value={name} maxlength={100} disabled={submitting} />
        </div>
      {/if}

      {#each fields as field (field.key)}
        <div class="space-y-2">
          <Label for="integration-{field.key}">{field.label}</Label>
          <Input
            id="integration-{field.key}"
            type={field.secret ? 'password' : 'text'}
            autocomplete={field.secret ? 'new-password' : 'off'}
            placeholder={field.placeholder}
            bind:value={values[field.key]}
            disabled={submitting}
          />
        </div>
      {/each}

      <p class="text-sm text-muted-foreground">{info.check}</p>

      {#if error}
        <Notice tone="danger" compact text={error} />
      {/if}

      <DialogFooter>
        <Button type="button" variant="outline" onclick={() => (open = false)} disabled={submitting}>Cancel</Button>
        <Button type="submit" disabled={!complete || submitting}>
          {submitting ? 'Checking the token...' : integration ? 'Reconnect' : 'Connect'}
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>
