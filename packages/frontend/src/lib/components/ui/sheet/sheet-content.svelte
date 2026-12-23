<script lang="ts">
	import { Dialog as DialogPrimitive, type WithoutChildrenOrChild } from "bits-ui";
	import type { Snippet } from "svelte";
	import * as Dialog from "../dialog/index.js";
	import { cn } from "$lib/utils.js";

	type Side = "right" | "left" | "bottom";

	let {
		ref = $bindable(null),
		class: className,
		side = "right",
		modal = true,
		portalProps,
		children,
		...restProps
	}: WithoutChildrenOrChild<DialogPrimitive.ContentProps> & {
		portalProps?: DialogPrimitive.PortalProps;
		side?: Side;
		/** false: no overlay, no focus trap, no scroll lock, outside clicks and Escape are left to the page. */
		modal?: boolean;
		children: Snippet;
	} = $props();

	const sideClass: Record<Side, string> = {
		right: "inset-y-0 right-0 h-full w-3/4 max-w-full border-l sm:max-w-md",
		left: "inset-y-0 left-0 h-full w-3/4 max-w-full border-r sm:max-w-md",
		bottom: "inset-x-0 bottom-0 max-h-[85dvh] w-full border-t",
	};

	const nonModal = $derived(
		modal
			? {}
			: {
					trapFocus: false,
					preventScroll: false,
					interactOutsideBehavior: "ignore" as const,
					escapeKeydownBehavior: "ignore" as const,
				}
	);
</script>

<Dialog.Portal {...portalProps}>
	{#if modal}
		<!-- Under the dialogs: one that asks about what is in the panel must never open behind it. -->
		<Dialog.Overlay class="z-[45]" data-sheet-overlay="" />
	{/if}
	<DialogPrimitive.Content
		bind:ref
		data-sheet-side={side}
		data-nonmodal={modal ? undefined : ''}
		class={cn(
			"bg-background fixed z-[45] flex flex-col overflow-y-auto shadow-lg",
			sideClass[side],
			className
		)}
		{...nonModal}
		{...restProps}
	>
		{@render children?.()}
	</DialogPrimitive.Content>
</Dialog.Portal>

<!-- Global: the content is rendered by bits-ui in a portal. It waits for the closing animation before it unmounts. -->
<style>
	:global([data-sheet-side]) {
		--sheet-away: translateX(100%);
	}
	:global([data-sheet-side='left']) {
		--sheet-away: translateX(-100%);
	}
	:global([data-sheet-side='bottom']) {
		--sheet-away: translateY(100%);
	}
	:global([data-sheet-side][data-state='open']) {
		animation: sheet-in 280ms cubic-bezier(0.16, 1, 0.3, 1);
	}
	:global([data-sheet-side][data-state='closed']) {
		animation: sheet-out 200ms ease-in forwards;
	}
	:global([data-sheet-overlay][data-state='open']) {
		animation: sheet-fade 280ms ease-out;
	}
	:global([data-sheet-overlay][data-state='closed']) {
		animation: sheet-fade 200ms ease-in reverse forwards;
	}
	@keyframes -global-sheet-in {
		from {
			transform: var(--sheet-away);
		}
	}
	@keyframes -global-sheet-out {
		to {
			transform: var(--sheet-away);
		}
	}
	@keyframes -global-sheet-fade {
		from {
			opacity: 0;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		:global([data-sheet-side][data-state]),
		:global([data-sheet-overlay][data-state]) {
			animation: none;
		}
	}
</style>
