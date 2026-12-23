<script lang="ts">
	import { ATTACK_PLATFORMS, type AttackScope } from '@logtide/shared';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import Button from '$lib/components/ui/button/button.svelte';
	import { setAttackScope } from '$lib/api/siem';
	import { toastStore } from '$lib/stores/toast';

	interface Props {
		open: boolean;
		scope: AttackScope;
		organizationId: string;
		canManage: boolean;
		onSaved: () => void;
	}

	let { open = $bindable(), scope, organizationId, canManage, onSaved }: Props = $props();

	// PRE is where reconnaissance happens: not something an organization has.
	const platforms = ATTACK_PLATFORMS.filter((p) => p !== 'PRE');

	let excluded = $state<string[]>([]);
	let includePreAttack = $state(false);
	let saving = $state(false);

	$effect(() => {
		if (!open) return;
		excluded = [...scope.excludedPlatforms];
		includePreAttack = scope.includePreAttack;
	});

	function toggle(platform: string, have: boolean) {
		excluded = have ? excluded.filter((p) => p !== platform) : [...excluded, platform];
	}

	async function save() {
		saving = true;
		try {
			await setAttackScope(organizationId, { excludedPlatforms: excluded, includePreAttack });
			open = false;
			onSaved();
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not save the scope');
		} finally {
			saving = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-h-[85vh] overflow-y-auto">
		<Dialog.Header>
			<Dialog.Title>What counts in the coverage</Dialog.Title>
			<Dialog.Description>
				Applies to the whole organization. Leave unchecked the platforms you do not have.
				{#if !canManage}Only owners and admins can change this.{/if}
			</Dialog.Description>
		</Dialog.Header>

		<fieldset disabled={!canManage}>
			<legend class="mb-1 text-sm font-semibold">Platforms you have</legend>
			<div class="grid grid-cols-2 gap-x-4">
				{#each platforms as platform (platform)}
					<label class="flex min-h-8 items-center gap-2 text-sm max-md:min-h-11">
						<Checkbox disabled={!canManage} checked={!excluded.includes(platform)} onCheckedChange={(v) => toggle(platform, v === true)} />
						{platform}
					</label>
				{/each}
			</div>
		</fieldset>

		<label class="flex min-h-11 items-start gap-2 text-sm">
			<Checkbox class="mt-0.5" disabled={!canManage} bind:checked={includePreAttack} />
			<span>
				Include Reconnaissance and Resource Development
				<span class="block text-muted-foreground">They leave almost no trace in your logs.</span>
			</span>
		</label>

		{#if canManage}
			<Dialog.Footer>
				<Button disabled={saving || excluded.length === platforms.length} onclick={save}>Save</Button>
			</Dialog.Footer>
		{/if}
	</Dialog.Content>
</Dialog.Root>
