<template>
	<!-- A question of the files panel, in the panel or over a pane (#1378): its title and its buttons
	     stay in view wherever they fit, what it says scrolls between them. It dims nothing around it. -->
	<div
		ref="card"
		class="files-question app-float surface-float"
		:class="`files-question--${place}`"
		role="dialog"
		tabindex="-1"
		data-own-escape
		@keydown.self="scrollContent"
	>
		<p class="files-question__title"><slot name="title" /></p>
		<div ref="content" class="files-question__content"><slot /></div>
		<div class="files-question__foot"><slot name="foot" /></div>
		<div class="files-question__buttons"><slot name="buttons" /></div>
	</div>
</template>

<script setup lang="ts">
import { ref } from "vue";

/**
 * Slots: `title`, the default one, `foot` (a note just above the buttons) and `buttons`, Cancel
 * first and the main one last. Its attributes go on the card, which the owner names and closes.
 */
defineProps<{ place: "pane" | "panel" }>();

const card = ref<HTMLElement | null>(null);
defineExpose({ card });

const content = ref<HTMLElement | null>(null);

/** The keys that scroll, pressed on the card itself, scroll what it says: a browser would look
    for what to scroll around the card, not in it. */
function scrollContent(event: KeyboardEvent): void {
	const box = content.value;
	if (box === null || event.altKey || event.ctrlKey || event.metaKey) return;
	if (event.shiftKey && event.key !== " ") return;
	const page = box.clientHeight * 0.9;
	const by = {
		ArrowDown: 40,
		ArrowUp: -40,
		PageDown: page,
		" ": event.shiftKey ? -page : page,
		PageUp: -page,
		End: box.scrollHeight,
		Home: -box.scrollHeight,
	}[event.key];
	if (by === undefined) return;
	const from = box.scrollTop;
	box.scrollTop += by;
	if (box.scrollTop !== from) event.preventDefault();
}
</script>

<style scoped>
/* Short of room, what it says gives way most; the title and the note scroll too, down to a line
   each. Lower than that, the card itself scrolls. */
.files-question {
	display: flex;
	flex-direction: column;
	overflow-y: auto;
	font-size: 12px;
	line-height: 1.4;
}

/* The panel's buttons under it give way first. Where the transfers leave less, what is left
   under the path is enough to scroll in, over what the list has no room for. */
.files-question--panel {
	position: relative;
	flex: 0 1 auto;
	min-height: min(160px, max(48px, 100% - 75px));
	max-height: 72%;
	margin: 8px;
}

.files-question--pane {
	position: absolute;
	left: 50%;
	top: 50%;
	transform: translate(-50%, -50%);
	z-index: 40;
	width: min(440px, calc(100% - 32px));
	max-height: calc(100% - 32px);
}

.files-question:focus {
	outline: none;
}

.files-question:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 1px;
}

/* A path in it may be thousands of characters long. */
.files-question__title {
	flex: 0 10 auto;
	min-height: 1.35em;
	max-height: calc(4 * 1.35em);
	margin: 12px 12px 0;
	overflow-y: auto;
	font-size: 13px;
	font-weight: 600;
	line-height: 1.35;
	overflow-wrap: anywhere;
}

.files-question__content {
	flex: 0 1000 auto;
	min-height: 32px;
	padding: 8px 12px 0;
	overflow-y: auto;
	overflow-wrap: anywhere;
}

.files-question__content:focus-visible,
.files-question__foot:focus-visible,
.files-question__title:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
}

.files-question__content :slotted(p) {
	margin: 0 0 8px;
}

.files-question__content :slotted(.files-question__to) {
	display: flex;
	flex-wrap: wrap;
	align-items: flex-start;
	gap: 6px 8px;
	margin: 0 0 8px;
}

/* What just failed is said here, in view whatever the content is scrolled to. */
.files-question__foot:not(:empty) {
	flex: 0 1 auto;
	min-height: 1.4em;
	max-height: calc(6 * 1.4em);
	margin: 4px 12px 0;
	overflow-y: auto;
	overflow-wrap: anywhere;
}

.files-question__foot > :slotted(p) {
	margin: 0;
}

.files-question__buttons {
	display: flex;
	flex-shrink: 0;
	padding: 8px 12px 12px;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 6px;
}

/* A label longer than the card goes to a second line. */
.files-question__buttons :slotted(.app-button) {
	height: auto;
	min-height: 30px;
	max-width: 100%;
	padding-block: 5px;
	line-height: 1.3;
	white-space: normal;
}
</style>
