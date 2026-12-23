<script lang="ts">
  import FoldSection from './FoldSection.svelte';
  let { open = false }: { open?: boolean } = $props();
</script>

<FoldSection id="part" title="Text" note="Of the rule" {open}>
  <input aria-label="Draft" />
</FoldSection>
