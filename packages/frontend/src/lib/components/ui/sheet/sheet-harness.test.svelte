<script lang="ts">
  import * as Sheet from './index.js';

  let {
    open = true,
    side = 'right',
    modal = true,
    onOutside = () => {},
    onOpenChange = () => {},
  }: {
    open?: boolean;
    side?: 'right' | 'left' | 'bottom';
    modal?: boolean;
    onOutside?: () => void;
    onOpenChange?: (open: boolean) => void;
  } = $props();
</script>

<button data-testid="outside" onclick={onOutside}>outside</button>
<Sheet.Root {open} {onOpenChange}>
  <Sheet.Content {side} {modal} data-testid="sheet-content">
    <Sheet.Title>Title</Sheet.Title>
    <Sheet.Description>Description</Sheet.Description>
    <button>inside</button>
  </Sheet.Content>
</Sheet.Root>
