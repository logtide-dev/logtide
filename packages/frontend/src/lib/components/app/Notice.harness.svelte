<script lang="ts">
  import Notice from './Notice.svelte';
  import { Button } from '$lib/components/ui/button';
  let { onAct = () => {}, ...rest }: { onAct?: () => void; [key: string]: unknown } = $props();
</script>

<Notice {...rest}>
  Two sign-ins came from <strong>far apart</strong>.
  {#snippet actions()}<Button size="sm" variant="outline" onclick={onAct}>Decide</Button>{/snippet}
</Notice>
