<script setup lang="ts">
import { ref, onMounted, onUnmounted } from "vue";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { windowMessages } from "../i18n/window-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";

const language = useDisplayLanguageStore();
const copy = (key: LocalizedMessage) => message(language.locale, key);

const BUILD_HASH: string = import.meta.env.VITE_BUILD_HASH ?? "dev";
const APP_VERSION: string | undefined = import.meta.env.VITE_APP_VERSION;
/** The release first, then the commit it was built from: "v0.11.0 · 61f859e". */
const BUILD_LABEL = APP_VERSION ? `v${APP_VERSION} · ${BUILD_HASH}` : BUILD_HASH;

const isTauri = ref(false);
const isMaximized = ref(false);

let unlisten: (() => void) | null = null;
let win: any = null;

async function initTauri() {
	try {
		const { getCurrentWindow } = await import("@tauri-apps/api/window");
		win = getCurrentWindow();
		isTauri.value = true;
		isMaximized.value = await win.isMaximized();
		unlisten = await win.onResized(async () => {
			if (win) isMaximized.value = await win.isMaximized();
		});
	} catch {
		// Not in Tauri context
	}
}

async function minimize() {
	await win?.minimize();
}

async function toggleMaximize() {
	await win?.toggleMaximize();
}

async function closeWindow() {
	await win?.close();
}

async function startDrag() {
	await win?.startDragging();
}

onMounted(initTauri);

onUnmounted(() => {
	unlisten?.();
});
</script>

<template>
	<div v-if="isTauri" class="titlebar surface-ground">
		<!-- Drag region: only this part is draggable -->
		<div class="titlebar-drag" @mousedown.left="startDrag" @dblclick="toggleMaximize">
			<!-- packaging/brand/lasterm-icon-small.svg: the drawing made for 16 to 24 px -->
			<svg class="titlebar-icon" width="20" height="20" viewBox="0 0 256 256" aria-hidden="true">
				<rect x="4" y="4" width="248" height="248" rx="56" fill="#7c6fef" />
				<polyline points="62,68 134,128 62,188" fill="none" stroke="#151832" stroke-width="44" stroke-linecap="round" stroke-linejoin="round" />
				<rect x="168" y="76" width="54" height="104" rx="8" fill="#9ddeb4" />
			</svg>
			<span class="titlebar-title">Lasterm</span>
			<span class="titlebar-build">{{ BUILD_LABEL }}</span>
		</div>

		<!-- Buttons: separate from drag region, no interference -->
		<div class="titlebar-buttons">
			<AppButton kind="quiet" icon class="titlebar-btn" :label="copy(windowMessages.minimize)" @click.stop="minimize">
				<svg width="10" height="1" viewBox="0 0 10 1"><rect width="10" height="1" fill="currentColor" /></svg>
			</AppButton>
			<AppButton kind="quiet" icon class="titlebar-btn" :label="copy(isMaximized ? windowMessages.restore : windowMessages.maximize)" @click.stop="toggleMaximize">
				<svg v-if="!isMaximized" width="10" height="10" viewBox="0 0 10 10">
					<rect x="0.5" y="0.5" width="9" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1" />
				</svg>
				<svg v-else width="10" height="10" viewBox="0 0 10 10">
					<rect x="2.5" y="0.5" width="7" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1" />
					<rect class="titlebar-restore-front" x="0.5" y="2.5" width="7" height="7" rx="1" stroke="currentColor" stroke-width="1" />
				</svg>
			</AppButton>
			<AppButton kind="quiet" icon class="titlebar-btn titlebar-btn-close" :label="copy(windowMessages.close)" @click.stop="closeWindow">
				<svg width="10" height="10" viewBox="0 0 10 10">
					<line x1="1" y1="1" x2="9" y2="9" stroke="currentColor" stroke-width="1.2" />
					<line x1="9" y1="1" x2="1" y2="9" stroke="currentColor" stroke-width="1.2" />
				</svg>
			</AppButton>
		</div>
	</div>
</template>

<style scoped>
.titlebar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	height: 32px;
	background: var(--s-ground);
	color: var(--s-soft);
	user-select: none;
	-webkit-user-select: none;
	flex-shrink: 0;
	/* Stay above PairingScreen overlay (z-index: 1000) */
	position: relative;
	z-index: 1100;
}

.titlebar-drag {
	display: flex;
	align-items: center;
	gap: 8px;
	padding-left: 10px;
	flex: 1;
	height: 100%;
	cursor: default;
}

.titlebar-icon {
	flex-shrink: 0;
}

.titlebar-title {
	font-size: 12px;
	font-weight: 500;
}

.titlebar-build {
	font-size: 10px;
	font-family: monospace;
	letter-spacing: 0.02em;
}

.titlebar-buttons {
	display: flex;
	height: 100%;
	flex-shrink: 0;
}

/* As wide and as tall as Windows draws them. */
.titlebar .titlebar-btn {
	width: 46px;
	height: 100%;
	border-radius: 0;
}

.titlebar .titlebar-btn:focus-visible {
	outline-offset: -2px;
}

/* The restore icon's front square, filled with the bar's ground over the one behind it. */
.titlebar-restore-front {
	fill: var(--s-ground);
}

.titlebar .titlebar-btn-close:hover {
	background: #e81123;
	color: #fff;
	outline-color: currentColor;
}
</style>
