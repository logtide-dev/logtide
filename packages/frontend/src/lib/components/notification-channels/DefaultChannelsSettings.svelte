<script lang="ts">
	import { notificationChannelsStore } from '$lib/stores/notification-channels';
	import { organizationStore } from '$lib/stores/organization';
	import { NOTIFICATION_EVENT_TYPES } from '@logtide/shared';
	import RoutingEventCard from './RoutingEventCard.svelte';
	import LoadError from '$lib/components/pipelines/LoadError.svelte';
	import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
	import type { NotificationEventType } from '$lib/api/notification-channels';

	interface Props {
		canEdit?: boolean;
	}

	let { canEdit = true }: Props = $props();

	const DESCRIPTIONS: Record<NotificationEventType, string> = {
		alert: 'An alert rule fires or resolves.',
		sigma: 'A detection rule matches logs.',
		incident: 'A security incident is created.',
		monitoring: 'A monitor goes down or recovers.',
		error: 'A new error group appears or a resolved one comes back.',
		project_health: 'Project stopped sending data, rejected records, clock problems on the sender.',
		hardware: 'A host reports failing disks, memory errors, overheating or other hardware problems.',
	};

	let currentOrg = $derived($organizationStore.currentOrganization);
	let defaultsLoading = $derived($notificationChannelsStore.defaultsLoading);

	let defaultsError = $derived($notificationChannelsStore.defaultsError);

	// Load defaults when org changes
	$effect(() => {
		if (currentOrg?.id) {
			notificationChannelsStore.loadDefaults(currentOrg.id);
		}
	});
</script>

<div class="space-y-4">
	{#if defaultsLoading}
		<!-- As tall as the event cards, so the rules below do not jump. -->
		<PageSkeleton label="Loading routing..." rows={NOTIFICATION_EVENT_TYPES.length} rowClass="h-64 sm:h-56" />
	{:else if defaultsError}
		<LoadError
			message="Could not load default destinations"
			onRetry={() => currentOrg && notificationChannelsStore.loadDefaults(currentOrg.id)}
		/>
	{:else}
		<div class="grid gap-4">
			{#each NOTIFICATION_EVENT_TYPES as eventType (eventType)}
				<RoutingEventCard {eventType} description={DESCRIPTIONS[eventType]} {canEdit} />
			{/each}
		</div>
	{/if}
</div>
