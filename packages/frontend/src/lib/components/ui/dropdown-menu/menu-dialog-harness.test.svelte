<!-- A menu whose entry opens a dialog, as the "..." of the pages do. -->
<script lang="ts">
  import * as DropdownMenu from './index.js';
  import * as Dialog from '../dialog/index.js';
  let open = $state(false);
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>More</DropdownMenu.Trigger>
  <DropdownMenu.Content>
    <DropdownMenu.Item onclick={() => (open = true)}>Import</DropdownMenu.Item>
    <DropdownMenu.Item>Nothing</DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>
<Dialog.Root bind:open>
  <Dialog.Content>
    <Dialog.Title>Import</Dialog.Title>
    <button>Upload</button>
    <textarea aria-label="Text"></textarea>
  </Dialog.Content>
</Dialog.Root>
