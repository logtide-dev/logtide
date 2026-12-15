<script lang="ts">
  import * as Sheet from './index.js';

  let {
    open = true,
    side = 'right',
    modal = true,
    onOutside = () => {},
  }: { open?: boolean; side?: 'right' | 'left' | 'bottom'; modal?: boolean; onOutside?: () => void } = $props();
</script>

<button data-testid="outside" onclick={onOutside}>outside</button>
<Sheet.Root {open}>
  <Sheet.Content {side} {modal} data-testid="sheet-content">
    <Sheet.Title>Title</Sheet.Title>
    <Sheet.Description>Description</Sheet.Description>
    <button>inside</button>
  </Sheet.Content>
</Sheet.Root>
