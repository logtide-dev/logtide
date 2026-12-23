<script lang="ts">
  import { readableError } from '$lib/utils/load-error';
  import Button from '$lib/components/ui/button/button.svelte';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    message: string;
    onRetry: () => void;
  }
  let { message, onRetry }: Props = $props();
</script>

<Notice tone="danger" compact text={readableError(message)}>
  {#snippet actions()}<Button size="sm" variant="outline" class="h-8 max-md:h-11" onclick={onRetry}>Try again</Button>{/snippet}
</Notice>
