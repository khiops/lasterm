<template>
	<!-- What a button does, in a sentence (#840). The button is the slot; it names `describedby`. -->
	<span
		ref="wrapper"
		class="button-hint"
		:data-own-escape="shown ? '' : undefined"
		@pointerenter="onPointerEnter"
		@pointerleave="hovered = false"
		@focusin="onFocusIn"
		@focusout="focused = false"
	>
		<slot :describedby="text === null ? undefined : hintId" />
		<!-- In the top layer, so that no scrolling list clips it. It touches the button: the
		     pointer goes from one to the other without leaving both. -->
		<span :id="hintId" ref="hint" class="button-hint__place" role="tooltip" popover="manual" :hidden="text === null">
			<span class="button-hint__text">{{ text }}</span>
		</span>
	</span>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";

/**
 * A sentence tied to a button, shown while the pointer is on either or the button has the focus,
 * until Esc; null for a button that needs none. Without a hover to show it on, it is a line under the button.
 */
const props = defineProps<{ text: string | null }>();

const hintId = useId();
const wrapper = ref<HTMLElement | null>(null);
const hint = ref<HTMLElement | null>(null);
const hovered = ref(false);
const focused = ref(false);
/** Hidden with Esc: until the pointer or the focus comes back. */
const dismissed = ref(false);
const shown = computed(
	() => props.text !== null && (hovered.value || focused.value) && !dismissed.value,
);

function onPointerEnter(event: PointerEvent): void {
	if (event.pointerType === "touch") return;
	dismissed.value = false;
	hovered.value = true;
}

function onFocusIn(): void {
	dismissed.value = false;
	focused.value = true;
}

/** Under the button, or over it when there is no room; within the window either way. */
function place(): void {
	const anchor = wrapper.value?.firstElementChild?.getBoundingClientRect();
	const box = hint.value;
	if (anchor === undefined || box === null) return;
	const { width, height } = box.getBoundingClientRect();
	const below = anchor.bottom + height <= window.innerHeight || anchor.top < height;
	box.style.top = `${below ? anchor.bottom : anchor.top - height}px`;
	box.style.left = `${Math.max(4, Math.min(anchor.left, window.innerWidth - width - 4))}px`;
}

function onKeydown(event: KeyboardEvent): void {
	if (event.key !== "Escape") return;
	dismissed.value = true;
	// From the button, Esc closes this and nothing behind it; from elsewhere it is not for us.
	if (wrapper.value?.contains(document.activeElement)) event.stopPropagation();
}

function listen(on: boolean): void {
	const change = on ? "addEventListener" : "removeEventListener";
	document[change]("keydown", onKeydown as EventListener, true);
	window[change]("scroll", place, true);
	window[change]("resize", place);
}

watch(shown, (now) => {
	const box = hint.value;
	// Already on screen, under the button.
	if (box === null || (now && window.matchMedia("(hover: none)").matches)) return;
	if (box.matches(":popover-open") !== now) box.togglePopover(now);
	listen(now);
	if (now) place();
});

// Another sentence, for a button that changed: the same element, placed for its new size.
watch(
	() => props.text,
	() => {
		if (shown.value) void nextTick(place);
	},
);

onBeforeUnmount(() => listen(false));
</script>

<style scoped>
.button-hint {
	display: inline-flex;
	flex-direction: column;
	align-items: flex-start;
}

.button-hint__place {
	position: fixed;
	inset: auto;
	margin: 0;
	padding: 4px 0;
	border: none;
	background: transparent;
	color: inherit;
	max-width: min(280px, calc(100vw - 8px));
}

.button-hint__text {
	display: block;
	padding: 6px 8px;
	border: 1px solid var(--nt-border);
	border-radius: 4px;
	background: rgb(var(--nt-bg-rgb));
	color: var(--nt-text-strong);
	box-shadow: var(--nt-shadow);
	font-size: 12px;
	font-weight: 400;
	line-height: 1.4;
	text-align: left;
	white-space: normal;
}

@media (hover: none) {
	.button-hint__place {
		display: block;
		position: static;
		padding: 2px 0 0;
	}

	.button-hint__text {
		padding: 0;
		border: none;
		background: none;
		color: inherit;
		box-shadow: none;
		font-size: 11px;
	}
}
</style>
