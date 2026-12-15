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
		right: "inset-y-0 right-0 h-full w-3/4 max-w-full border-l data-[state=open]:slide-in-from-right data-[state=closed]:slide-out-to-right sm:max-w-md",
		left: "inset-y-0 left-0 h-full w-3/4 max-w-full border-r data-[state=open]:slide-in-from-left data-[state=closed]:slide-out-to-left sm:max-w-md",
		bottom: "inset-x-0 bottom-0 max-h-[85dvh] w-full border-t data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom",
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
		<Dialog.Overlay data-sheet-overlay="" />
	{/if}
	<DialogPrimitive.Content
		bind:ref
		class={cn(
			"data-[state=open]:animate-in data-[state=closed]:animate-out motion-reduce:animate-none bg-background fixed z-50 flex flex-col overflow-y-auto shadow-lg duration-300",
			sideClass[side],
			className
		)}
		{...nonModal}
		{...restProps}
	>
		{@render children?.()}
	</DialogPrimitive.Content>
</Dialog.Portal>
