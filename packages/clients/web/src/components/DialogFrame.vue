<template>
	<div
		class="dialog-frame"
		:style="{ '--dialog-layer': layer }"
		@pointerdown.capture="onPress"
		@click.self="onBackdropClick"
	>
		<div
			ref="card"
			class="dialog-frame__card app-float surface-float"
			:style="{ '--dialog-width': `${width}px` }"
			:aria-labelledby="titleId"
			v-bind="$attrs"
		>
			<header class="dialog-frame__head">
				<slot name="icon" />
				<h2 :id="titleId" class="dialog-frame__title">{{ title }}</h2>
				<AppButton
					v-if="closeLabel !== undefined"
					kind="quiet"
					icon
					class="dialog-frame__close"
					:label="closeLabel"
					@click="emit('close')"
				>
					<AppIcon name="close" />
				</AppButton>
			</header>
			<slot name="top" />
			<div
				ref="content"
				class="dialog-frame__content"
				:tabindex="scrollsAlone ? 0 : undefined"
				:role="scrollsAlone ? 'region' : undefined"
				:aria-labelledby="scrollsAlone ? titleId : undefined"
			>
				<slot />
			</div>
			<footer v-if="$slots.buttons" class="dialog-frame__buttons">
				<slot name="buttons" />
			</footer>
		</div>
	</div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, onUpdated, ref, useId } from "vue";
import { firstTabbable } from "../utils/focusable.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";

/**
 * What every dialog is drawn in (#1378): the backdrop, the card, its title, its cross when it has
 * one, its content, which scrolls, and its row of buttons. The card never leaves the window.
 *
 * It draws only. The dialog keeps its `role`, its `aria-modal` and its keys, which it writes on
 * this component and which go on the card, and its keyboard: `useModalFocus` on `card`. `content` is
 * what scrolls, for a dialog that shows another content in it.
 *
 * - `layer`: the backdrop's z-index; `useModalFocus` with `raiseOnOpen` puts it higher.
 * - `closeLabel`: the cross's name, for a dialog that has one.
 * - `buttons`: `AppButton`s 36 px high (`large`), Cancel first, the action last.
 * - `icon` stands before the title; `top` under it, above what scrolls: tabs.
 * - `close`: the cross was pressed; `backdrop`: a press beside the card, which began there. A dialog
 *   that may not be left that way does nothing of it.
 */
defineOptions({ inheritAttrs: false });
withDefaults(defineProps<{ title: string; layer: number; width?: number; closeLabel?: string }>(), {
	width: 420,
});
const emit = defineEmits<{ close: []; backdrop: [] }>();

const titleId = `dialog-title-${useId()}`;
const card = ref<HTMLElement | null>(null);
const content = ref<HTMLElement | null>(null);
defineExpose({ card, content });

// Text selected from the card outwards ends its press on the backdrop, which then gets the click.
let pressedInCard = false;
function onPress(event: PointerEvent): void {
	pressedInCard = event.target !== event.currentTarget;
}
function onBackdropClick(): void {
	if (!pressedInCard) emit("backdrop");
}

// A content that scrolls with no control in it takes the keyboard itself, or it could not scroll.
const scrollsAlone = ref(false);
function measure(): void {
	const el = content.value;
	scrollsAlone.value =
		el !== null && el.scrollHeight > el.clientHeight && firstTabbable(el) === null;
}
const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
onMounted(() => {
	measure();
	if (content.value !== null) observer?.observe(content.value);
});
onUpdated(measure);
onBeforeUnmount(() => observer?.disconnect());
</script>

<style scoped>
.dialog-frame {
	position: fixed;
	inset: 0;
	/* A variable, so that drawing the frame again leaves the layer `useModalFocus` raised it to. */
	--dialog-layer: 2000;
	z-index: var(--dialog-layer);
	display: flex;
	align-items: center;
	justify-content: center;
	box-sizing: border-box;
	padding: 16px;
	background: var(--nt-overlay);
}

.dialog-frame__card {
	display: flex;
	flex-direction: column;
	--dialog-width: 420px;
	width: min(var(--dialog-width), 100%);
	max-height: 100%;
	overflow: hidden;
	font-size: 13px;
	line-height: 1.45;
}

.dialog-frame__card:focus {
	outline: none;
}

.dialog-frame__head {
	display: flex;
	flex-shrink: 0;
	align-items: flex-start;
	gap: 10px;
	padding: 18px 12px 0 20px;
}

.dialog-frame__title {
	flex: 1;
	min-width: 0;
	margin: 0;
	padding: 2px 8px 0 0;
	font-size: 15px;
	font-weight: 600;
	line-height: 1.35;
	overflow-wrap: anywhere;
	text-wrap: balance;
}

.dialog-frame__close {
	margin-top: -4px;
}

.dialog-frame__content {
	flex: 1 1 auto;
	min-height: 0;
	padding: 12px 20px 20px;
	overflow: auto;
	overflow-wrap: anywhere;
}

.dialog-frame__content:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: -2px;
}

.dialog-frame__buttons {
	display: flex;
	flex-shrink: 0;
	flex-wrap: wrap;
	justify-content: flex-end;
	gap: 8px;
	padding: 0 20px 20px;
}

/* A label longer than the card goes to a second line. */
.dialog-frame__buttons :slotted(.app-button) {
	height: auto;
	min-height: 36px;
	max-width: 100%;
	padding-block: 6px;
	line-height: 1.3;
	white-space: normal;
}
</style>
