<script lang="ts">
  import { readableError } from '$lib/utils/load-error';
  import Button from '$lib/components/ui/button/button.svelte';

  interface Props {
    message: string;
    onRetry: () => void;
  }
  let { message, onRetry }: Props = $props();
</script>

<div class="flex flex-wrap items-center gap-3 text-sm" role="alert">
  <p class="text-destructive-text">{readableError(message)}</p>
  <Button variant="outline" size="sm" onclick={onRetry}>Try again</Button>
</div>
