
<template>
	<!-- SshKeyCard component -->
	<div
		v-if="entry.type === 'directory'"
		class="key-card key-card--dir surface-row"
		@click="emit('select')"
	>
		<svg class="key-card-icon" width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
			<path d="M2 4.5C2 3.67 2.67 3 3.5 3H7l1.5 2H14.5C15.33 5 16 5.67 16 6.5V13.5C16 14.33 15.33 15 14.5 15H3.5C2.67 15 2 14.33 2 13.5V4.5Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
		</svg>
		<span class="key-card-name">{{ entry.name }}</span>
		<span v-if="entry.items !== undefined" class="key-card-badge key-card-badge--count">
			{{ formatCount(language.formatLocale, entry.items) }}
		</span>
		<svg class="key-card-chevron" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
			<path d="M5 3l4 4-4 4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
		</svg>
	</div>
	<!-- Key mode -->
	<div
		v-else
		class="key-card key-card--key surface-row"
		:class="{ 'key-card--selected surface-row--selected': selected }"
		@click="emit('select')"
	>
		<div class="key-card-main">
			<svg class="key-card-icon key-card-icon--key" width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true">
				<circle cx="7" cy="9" r="4" stroke="currentColor" stroke-width="1.3"/>
				<path d="M10.5 9H16M14 7v2M12 7v2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
			</svg>
			<span class="key-card-name key-card-name--mono">{{ entry.name }}</span>
			<div class="key-card-badges">
				<span v-if="entry.algorithm" :class="['key-card-badge', 'key-card-badge--algo', algoBadgeClass(entry.algorithm)]">{{ entry.algorithm }}</span>
				<span v-if="entry.encrypted" class="key-card-badge key-card-badge--danger">{{ text(copy.encrypted) }}</span>
			</div>
			<AppButton
				v-if="!confirmDelete"
				icon
				size="small"
				kind="quiet"
				class="key-card-delete"
				:label="text(copy.deleteKey)"
				@click.stop="confirmDelete = true"
			>
				<AppIcon name="trash" />
			</AppButton>
			<!-- Cancel stands where the bin was, so that a second click deletes nothing. In a narrow
			     window it goes to the next line: the bin's place stays, and does nothing. -->
			<span v-if="confirmDelete" class="key-card-bin-place" @click.stop></span>
			<div v-if="confirmDelete" class="key-card-confirm" @click.stop>
				<span class="key-card-confirm-label">{{ text(copy.deleteQuestion) }}</span>
				<AppButton size="small" kind="danger" class="key-card-confirm-btn key-card-confirm-btn--danger" @click.stop="emit('delete')">{{ text(copy.delete) }}</AppButton>
				<AppButton size="small" class="key-card-confirm-btn" @click.stop="confirmDelete = false">{{ text(copy.cancel) }}</AppButton>
			</div>
		</div>
		<div class="key-card-meta">
			<span v-if="entry.bits" class="key-card-meta-item">{{ text(copy.bits, { count: formatCount(language.formatLocale, entry.bits) }) }}</span>
			<span v-if="entry.mtime" class="key-card-meta-item">{{ formatDate(entry.mtime) }}</span>
			<span v-if="entry.fingerprint" class="key-card-meta-item key-card-fingerprint" :title="entry.fingerprint">{{ truncateFingerprint(entry.fingerprint) }}</span>
		</div>
	</div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import type { SshKeyEntry } from "@lasterm/shared";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { sshKeyPickerMessages as copy } from "../i18n/ssh-import-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";

const props = defineProps<{
	entry: SshKeyEntry;
	selected: boolean;
}>();

const emit = defineEmits<{
	select: [];
	delete: [];
}>();

const confirmDelete = ref(false);
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

/** The badge's colour, by algorithm: its rule names one that reads on the surface (#936). */
function algoBadgeClass(algorithm: string): string {
	const alg = algorithm.toUpperCase();
	if (alg.includes("ED25519")) return "key-card-badge--ed25519";
	if (alg.includes("ECDSA")) return "key-card-badge--ecdsa";
	if (alg.includes("RSA")) return "key-card-badge--rsa";
	if (alg.includes("DSA")) return "key-card-badge--dsa";
	return "key-card-badge--other-algo";
}

function truncateFingerprint(fp: string): string {
	const idx = fp.indexOf("SHA256:");
	if (idx !== -1) {
		return fp.slice(0, idx + "SHA256:".length + 12);
	}
	return fp.slice(0, 12);
}

function formatDate(mtime: string): string {
	try {
		return new Date(mtime).toLocaleDateString(language.formatLocale, {
			year: "numeric",
			month: "short",
			day: "numeric",
		});
	} catch {
		return mtime;
	}
}
</script>

<style scoped>
.key-card {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 10px 12px;
	border: 1px solid var(--s-line);
	border-radius: 10px;
	cursor: pointer;
}

.key-card--selected {
	border-color: var(--s-mark);
	box-shadow: 0 0 0 1px var(--s-mark);
}

.key-card--key {
	flex-direction: column;
	align-items: stretch;
	gap: 6px;
}

.key-card-main {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: flex-end;
	gap: 6px 8px;
}

.key-card-icon,
.key-card-chevron {
	flex-shrink: 0;
}

.key-card-name {
	flex: 1;
	min-width: 6em;
	overflow-wrap: anywhere;
	color: var(--s-text);
	font-size: 13px;
	font-weight: 500;
}

.key-card-name--mono {
	font-family: ui-monospace, "SFMono-Regular", "Cascadia Code", monospace;
	font-size: 12px;
}

.key-card-badges {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
}

/* A badge's colour is its text's and its border's; it has no wash of its own, for the card has
   one under it when hovered. */
.key-card-badge {
	--badge: var(--s-soft);
	display: inline-flex;
	align-items: center;
	padding: 1px 6px;
	border: 1px solid color-mix(in srgb, var(--badge) 45%, transparent);
	border-radius: 6px;
	color: var(--badge);
	font-size: 11px;
	font-weight: 500;
	white-space: nowrap;
}

.key-card-badge--ed25519 {
	--badge: var(--s-text);
}

.key-card-badge--ecdsa {
	--badge: var(--s-success);
}

.key-card-badge--rsa {
	--badge: var(--s-warning);
}

.key-card-badge--dsa,
.key-card-badge--danger {
	--badge: var(--s-danger);
}

.key-card-meta {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 10px;
	padding-left: 26px;
	font-size: 11px;
}

.key-card-fingerprint {
	font-family: ui-monospace, "SFMono-Regular", monospace;
	cursor: help;
}

.key-card-bin-place {
	width: 24px;
	height: 24px;
	cursor: default;
}

.key-card-confirm {
	/* The buttons' washes stand on the ground, not on the row's: washes never add up. */
	background: var(--s-ground);
	border-radius: 6px;
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	cursor: default;
}

.key-card-confirm-label {
	font-size: 12px;
}
</style>
