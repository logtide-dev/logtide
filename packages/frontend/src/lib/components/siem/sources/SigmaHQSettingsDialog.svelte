<!-- How SigmaHQ is followed: when it updates, where its rules start, and which release to stay on. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { sourcesAPI, type SigmaHQSource, type SourceRuleState, type SourceUpdateMode } from '$lib/api/sigma-sources';
  import { toastStore } from '$lib/stores/toast';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { RULE_STATES, UPDATE_MODES } from './source-text';

  interface Props {
    open: boolean;
    organizationId: string;
    source: SigmaHQSource;
    onSaved: () => void;
  }

  let { open = $bindable(false), organizationId, source, onSaved }: Props = $props();

  const uid = $props.id();

  let updateMode = $state('');
  let initialState = $state('');
  let release = $state('');
  let saving = $state(false);
  let error = $state('');

  $effect(() => {
    if (!open) return;
    untrack(() => {
      updateMode = source.updateMode;
      initialState = source.initialState;
      release = source.pinnedRelease ?? '';
      error = '';
    });
  });

  // Only what changed is sent.
  const changes = $derived({
    ...(updateMode !== source.updateMode && { updateMode: updateMode as SourceUpdateMode }),
    ...(initialState !== source.initialState && { initialState: initialState as SourceRuleState }),
    ...(release.trim() !== (source.pinnedRelease ?? '') && { pinnedRelease: release.trim() || null }),
  });

  async function save() {
    if (saving || Object.keys(changes).length === 0) return;
    saving = true;
    error = '';
    try {
      await sourcesAPI.updateSigmaHQ(organizationId, changes);
      open = false;
      toastStore.success('SigmaHQ settings saved');
      onSaved();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the settings';
    } finally {
      saving = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-md">
    <Dialog.Header>
      <Dialog.Title>SigmaHQ settings</Dialog.Title>
      <Dialog.Description>A sync updates the rules you have. Which rules to import is chosen on the Rules page.</Dialog.Description>
    </Dialog.Header>
    <form
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div class="space-y-1">
        <Label for="{uid}-mode">When a release comes out</Label>
        <SelectField id="{uid}-mode" class="w-full max-md:h-11" bind:value={updateMode} options={UPDATE_MODES} />
      </div>
      <div class="space-y-1">
        <Label for="{uid}-state">Imported rules start in</Label>
        <SelectField id="{uid}-state" class="w-full max-md:h-11" bind:value={initialState} options={RULE_STATES} />
      </div>
      <div class="space-y-1">
        <Label for="{uid}-release">Stay on release (optional)</Label>
        <Input id="{uid}-release" list="{uid}-releases" placeholder="Follow the newest" bind:value={release} />
        <datalist id="{uid}-releases">
          {#each source.releases as r (r.tag)}<option value={r.tag}></option>{/each}
        </datalist>
      </div>
      {#if error}<p role="alert" class="text-sm text-destructive-text">{error}</p>{/if}
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (open = false)} disabled={saving}>Cancel</Button>
        <Button type="submit" disabled={saving || Object.keys(changes).length === 0}>Save</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
