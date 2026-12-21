<script lang="ts">
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import {
    UNSAVED_CHANGES_TITLE,
    UNSAVED_CHANGES_MESSAGE,
    UNSAVED_CHANGES_CONFIRM_LABEL,
  } from '$lib/utils/unsaved-changes';

  interface Props {
    /** The action waiting for the answer (leave the page, discard the edit). Null when closed. */
    pending: (() => void) | null;
  }

  let { pending = $bindable(null) }: Props = $props();
</script>

<ConfirmDialog
  bind:open={() => pending !== null, (v) => { if (!v) pending = null; }}
  title={UNSAVED_CHANGES_TITLE}
  description={UNSAVED_CHANGES_MESSAGE}
  confirmLabel={UNSAVED_CHANGES_CONFIRM_LABEL}
  onConfirm={() => pending?.()}
/>
