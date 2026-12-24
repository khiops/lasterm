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
	>
		<p class="files-question__title"><slot name="title" /></p>
		<div class="files-question__content"><slot /></div>
		<div class="files-question__foot">
			<slot name="foot" />
			<div class="files-question__buttons"><slot name="buttons" /></div>
		</div>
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
</script>

<style scoped>
/* Lower than its title and buttons, the card itself scrolls. */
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
	flex-shrink: 0;
	max-height: calc(4 * 1.35em);
	margin: 12px 12px 0;
	overflow-y: auto;
	font-size: 13px;
	font-weight: 600;
	line-height: 1.35;
	overflow-wrap: anywhere;
}

.files-question__content {
	flex: 0 1 auto;
	min-height: 40px;
	padding: 8px 12px 0;
	overflow-y: auto;
	overflow-wrap: anywhere;
}

.files-question__content:focus-visible,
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

.files-question__foot {
	flex-shrink: 0;
	padding: 4px 12px 12px;
}

/* What just failed is said here, in view whatever the content is scrolled to. */
.files-question__foot > :slotted(p) {
	max-height: calc(4 * 1.4em);
	margin: 0 0 8px;
	overflow-y: auto;
	overflow-wrap: anywhere;
}

.files-question__buttons {
	display: flex;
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
