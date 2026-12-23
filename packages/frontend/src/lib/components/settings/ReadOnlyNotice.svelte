<script lang="ts">
  import Lock from '@lucide/svelte/icons/lock';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    requiredRole?: 'admin' | 'owner';
    what: string;
  }

  let { requiredRole = 'admin', what }: Props = $props();

  let who = $derived(
    requiredRole === 'owner' ? 'the organization owner' : 'organization owners and admins'
  );
</script>

<Notice
  compact
  role="note"
  icon={Lock}
  text="Only {who} can change {what}. You can view the current configuration."
  data-testid="read-only-notice"
/>
