<script lang="ts">
	import {
		detectionPacksAPI,
		type DetectionPackWithStatus,
		type ThresholdMap,
		type SigmaLevel,
	} from "$lib/api/detection-packs";
	import { toastStore } from "$lib/stores/toast";
	import * as Dialog from "$lib/components/ui/dialog";
	import Button from "$lib/components/ui/button/button.svelte";
	import Label from "$lib/components/ui/label/label.svelte";
	import { Badge } from "$lib/components/ui/badge";
	import { Checkbox } from "$lib/components/ui/checkbox";
	import * as Select from "$lib/components/ui/select";
	import Spinner from "$lib/components/Spinner.svelte";
	import { ChannelSelector } from "$lib/components/notification-channels";
	import WillNotify from "$lib/components/notification-channels/WillNotify.svelte";
	import { severityTone } from "$lib/utils/severity";
	import { packDestinationCopy } from "$lib/components/siem/shared/pack-copy";
	import { packCategoryBadge } from "$lib/components/siem/shared/pack-category";
	import { referenceLabel } from "$lib/components/siem/shared/reference-label";
	import Rocket from "@lucide/svelte/icons/rocket";
	import Shield from "@lucide/svelte/icons/shield";
	import Database from "@lucide/svelte/icons/database";
	import CreditCard from "@lucide/svelte/icons/credit-card";
	import Cpu from "@lucide/svelte/icons/cpu";
	import CheckCircle from "@lucide/svelte/icons/check-circle";
	import XCircle from "@lucide/svelte/icons/x-circle";
	import ExternalLink from "@lucide/svelte/icons/external-link";
	import Tag from "@lucide/svelte/icons/tag";

	interface Props {
		open: boolean;
		pack: DetectionPackWithStatus | null;
		organizationId: string;
		onSuccess?: () => void;
		onOpenChange?: (open: boolean) => void;
		/** Owners and admins enable, change and disable packs; members only look. */
		canManage?: boolean;
	}

	let {
		open = $bindable(),
		pack,
		organizationId,
		onSuccess,
		onOpenChange,
		canManage = true,
	}: Props = $props();

	let customThresholds = $state<ThresholdMap>({});
	let selectedChannelIds = $state<string[]>([]);
	let startInTest = $state(false);
	let submitting = $state(false);
	let disabling = $state(false);

	const iconMap: Record<string, typeof Rocket> = {
		rocket: Rocket,
		shield: Shield,
		database: Database,
		"credit-card": CreditCard,
		cpu: Cpu,
	};

	const levelOptions: { value: SigmaLevel; label: string }[] = [
		{ value: "informational", label: "Informational" },
		{ value: "low", label: "Low" },
		{ value: "medium", label: "Medium" },
		{ value: "high", label: "High" },
		{ value: "critical", label: "Critical" },
	];

	function initializeThresholds() {
		if (!pack) return;

		const initial: ThresholdMap = {};
		for (const rule of pack.rules) {
			const existing = pack.customThresholds?.[rule.id];
			initial[rule.id] = {
				level: existing?.level ?? rule.level,
			};
		}
		customThresholds = initial;
	}

	function resetForm() {
		selectedChannelIds = [];
		startInTest = false;
		submitting = false;
		disabling = false;
		initializeThresholds();
	}

	$effect(() => {
		if (open && pack) {
			initializeThresholds();
		}
	});

	$effect(() => {
		if (!open) {
			resetForm();
		}
	});

	async function handleEnable() {
		if (!pack) return;

		submitting = true;

		try {
			await detectionPacksAPI.enablePack(pack.id, {
				organizationId,
				customThresholds,
				channelIds: selectedChannelIds.length > 0 ? selectedChannelIds : undefined,
				startInTest: startInTest || undefined,
			});

			toastStore.success(startInTest ? `${pack.name} enabled in test` : `${pack.name} enabled`);
			resetForm();
			open = false;
			onSuccess?.();
		} catch (error) {
			toastStore.error(
				error instanceof Error ? error.message : "Could not enable the pack"
			);
		} finally {
			submitting = false;
		}
	}

	async function handleDisable() {
		if (!pack) return;

		disabling = true;

		try {
			await detectionPacksAPI.disablePack(pack.id, organizationId);

			toastStore.success(`${pack.name} disabled`);
			resetForm();
			open = false;
			onSuccess?.();
		} catch (error) {
			toastStore.error(
				error instanceof Error ? error.message : "Could not disable the pack"
			);
		} finally {
			disabling = false;
		}
	}

	async function handleUpdateThresholds() {
		if (!pack) return;

		submitting = true;

		try {
			await detectionPacksAPI.updateThresholds(pack.id, {
				organizationId,
				customThresholds,
			});

			toastStore.success("Settings updated");
			onSuccess?.();
		} catch (error) {
			toastStore.error(
				error instanceof Error ? error.message : "Could not update the settings"
			);
		} finally {
			submitting = false;
		}
	}

	function getMitreTag(tag: string): { type: "tactic" | "technique"; name: string } | null {
		const lowerTag = tag.toLowerCase();
		if (/^attack\.t\d{4}(\.\d{3})?$/i.test(lowerTag)) {
			return { type: "technique", name: tag.replace("attack.", "").toUpperCase() };
		}
		if (lowerTag.startsWith("attack.") && !lowerTag.match(/^attack\.t\d/)) {
			return { type: "tactic", name: tag.replace("attack.", "").replace(/_/g, " ") };
		}
		return null;
	}

	function formatDetectionPattern(detection: Record<string, unknown>): string {
		const parts: string[] = [];
		for (const [key, value] of Object.entries(detection)) {
			if (key === "condition") continue;
			if (Array.isArray(value)) {
				parts.push(`${key}: [${value.slice(0, 3).join(", ")}${value.length > 3 ? "..." : ""}]`);
			} else if (typeof value === "object" && value !== null) {
				const obj = value as Record<string, unknown>;
				for (const [subKey, subVal] of Object.entries(obj)) {
					if (Array.isArray(subVal)) {
						parts.push(`${subKey}: [${subVal.slice(0, 2).join(", ")}${subVal.length > 2 ? "..." : ""}]`);
					}
				}
			}
		}
		return parts.join(" | ") || "Pattern-based detection";
	}
</script>

<Dialog.Root
	{open}
	onOpenChange={(o) => {
		open = o;
		onOpenChange?.(o);
	}}
>
	<Dialog.Content class="max-w-3xl max-h-[90vh] overflow-y-auto">
		{#if pack}
			{@const Icon = iconMap[pack.icon] || Rocket}
			<Dialog.Header>
				<div class="flex items-center gap-3">
					<div
						class="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center"
					>
						<Icon class="w-5 h-5 text-primary" />
					</div>
					<div>
						<Dialog.Title class="flex items-center gap-2">
							{pack.name}
							{#if pack.enabled}
								<Badge variant="default" class="gap-1">
									<CheckCircle class="w-3 h-3" />
									Enabled
								</Badge>
							{:else}
								<Badge variant="secondary">Disabled</Badge>
							{/if}
						</Dialog.Title>
						<Dialog.Description class="mt-1">
							{pack.description}
						</Dialog.Description>
					</div>
				</div>
			</Dialog.Header>

			<div class="space-y-6 py-4">
				<!-- Pack Info -->
				<div class="flex items-center gap-2 flex-wrap">
					<Badge variant="outline" class={packCategoryBadge(pack.category)}>
						{pack.category}
					</Badge>
					<span class="text-sm text-muted-foreground">
						{pack.rules.length.toLocaleString('en-US')} Sigma rules
					</span>
					{#if pack.enabled && pack.generatedRulesCount > 0}
						<span class="text-sm text-muted-foreground">
							({pack.generatedRulesCount} active)
						</span>
					{/if}
					{#if pack.author}
						<span class="text-sm text-muted-foreground">
							by {pack.author}
						</span>
					{/if}
					{#if pack.version}
						<Badge variant="outline" class="text-xs">v{pack.version}</Badge>
					{/if}
				</div>

				<!-- Rules List with Level Customization -->
				<div class="space-y-4">
					<h4 class="font-medium text-sm">Detection rules</h4>
					<div class="space-y-3">
						{#each pack.rules as rule}
							<div class="border rounded-lg p-4 space-y-3">
								<div class="flex items-start justify-between">
									<div class="flex-1">
										<h5 class="font-medium">{rule.name}</h5>
										<p class="text-sm text-muted-foreground">
											{rule.description}
										</p>
									</div>
									<Badge variant="outline" class={severityTone(customThresholds[rule.id]?.level ?? rule.level).badge}>
										{customThresholds[rule.id]?.level ?? rule.level}
									</Badge>
								</div>

								<!-- Detection Pattern Preview -->
								<div class="bg-muted/50 rounded p-2 text-xs font-mono">
									{formatDetectionPattern(rule.detection)}
								</div>

								<!-- MITRE ATT&CK Tags -->
								{#if rule.tags && rule.tags.length > 0}
									<div class="flex flex-wrap gap-1">
										{#each rule.tags as tag}
											{@const mitre = getMitreTag(tag)}
											{#if mitre}
												<Badge
													variant="outline"
													class="text-xs {mitre.type === 'technique' ? severityTone('critical').badge : severityTone('informational').badge}"
												>
													<Tag class="w-3 h-3 mr-1" />
													{mitre.name}
												</Badge>
											{/if}
										{/each}
									</div>
								{/if}

								<!-- Level Override -->
								<div class="flex items-center gap-4">
									<div class="flex items-center gap-2">
										<Label for="level-{rule.id}" class="text-xs whitespace-nowrap">
											Severity level
										</Label>
										<Select.Root
											type="single"
											value={customThresholds[rule.id]?.level ?? rule.level}
											onValueChange={(v) => {
												customThresholds = {
													...customThresholds,
													[rule.id]: {
														...customThresholds[rule.id],
														level: v as SigmaLevel,
													},
												};
											}}
											disabled={submitting || disabling}
										>
											<Select.Trigger class="w-32 h-8 text-xs">
												{customThresholds[rule.id]?.level ?? rule.level}
											</Select.Trigger>
											<Select.Content>
												{#each levelOptions as opt}
													<Select.Item value={opt.value}>{opt.label}</Select.Item>
												{/each}
											</Select.Content>
										</Select.Root>
									</div>
									{#if rule.references && rule.references.length > 0}
										<a
											href={rule.references[0]}
											target="_blank"
											rel="noopener noreferrer"
											class="text-xs text-muted-foreground hover:text-primary-text flex items-center gap-1"
										>
											<ExternalLink class="w-3 h-3" />
											{referenceLabel(rule.references[0])}
										</a>
									{/if}
								</div>
							</div>
						{/each}
					</div>
				</div>

				{#if !pack.enabled && canManage}
					<label class="flex items-start gap-3 border-t pt-4 text-sm">
						<Checkbox
							class="mt-0.5"
							checked={startInTest}
							disabled={submitting}
							onCheckedChange={(v) => (startInTest = v === true)}
							aria-label="Start in test"
						/>
						<span>
							<span class="font-medium">Start in test</span>
							<span class="block text-xs text-muted-foreground">
								The rules record what they find apart, open no incident and notify nobody until you promote them
								to Production.
							</span>
						</span>
					</label>
				{/if}

				<!-- Notification Settings (only for enabling) -->
				{#if !pack.enabled}
					<div class="space-y-4 border-t pt-4">
						<h4 class="font-medium text-sm">Notification settings</h4>

						<div class="space-y-2">
							<Label>Notification destinations (optional)</Label>
							<ChannelSelector
								selectedIds={selectedChannelIds}
								onSelectionChange={(ids) => (selectedChannelIds = ids)}
								disabled={submitting}
								placeholder="Select destinations"
							/>
							<WillNotify eventType="sigma" channelIds={selectedChannelIds} />
							<p class="text-xs text-muted-foreground">
								Choose the destinations that receive a notification when a detection triggers.
								You can add these later from the Rules page.
							</p>
						</div>
					</div>
				{/if}

				<!-- Where matches appear -->
				<div class="bg-muted/50 rounded-lg p-4 space-y-2">
					<h4 class="font-medium text-sm flex items-center gap-2">
						<Shield class="w-4 h-4" />
						Where matches appear
					</h4>
					<p class="text-xs text-muted-foreground" data-testid="pack-destination">
						{packDestinationCopy(pack.category).summary}
					</p>
				</div>
			</div>

			<Dialog.Footer class="flex-col sm:flex-row gap-2">
				{#if !canManage}
					<p class="text-sm text-muted-foreground sm:mr-auto" data-testid="pack-readonly">
						Only organization owners and admins can change detection packs.
					</p>
					<Button variant="outline" onclick={() => (open = false)}>Close</Button>
				{:else if pack.enabled}
					<Button
						variant="destructive"
						onclick={handleDisable}
						disabled={disabling || submitting}
						class="gap-2"
					>
						{#if disabling}
							<Spinner size="sm" />
						{:else}
							<XCircle class="w-4 h-4" />
						{/if}
						Disable pack
					</Button>
					<div class="flex-1"></div>
					<Button
						variant="outline"
						onclick={() => (open = false)}
						disabled={submitting || disabling}
					>
						Cancel
					</Button>
					<Button onclick={handleUpdateThresholds} disabled={submitting || disabling}>
						{#if submitting}
							<Spinner size="sm" className="mr-2" />
						{/if}
						Save changes
					</Button>
				{:else}
					<Button
						variant="outline"
						onclick={() => (open = false)}
						disabled={submitting}
					>
						Cancel
					</Button>
					<Button onclick={handleEnable} disabled={submitting} class="gap-2">
						{#if submitting}
							<Spinner size="sm" />
						{:else}
							<CheckCircle class="w-4 h-4" />
						{/if}
						Enable pack
					</Button>
				{/if}
			</Dialog.Footer>
		{/if}
	</Dialog.Content>
</Dialog.Root>
