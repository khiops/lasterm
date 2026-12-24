<template>
	<Teleport to="body">
		<DialogFrame
			v-if="show"
			ref="frame"
			class="about-modal"
			role="dialog"
			aria-modal="true"
			:title="t(copy.title)"
			:layer="10000"
			:width="380"
			:close-label="t(copy.close)"
			@close="emit('close')"
			@backdrop="emit('close')"
			@keydown="onKeydown"
		>
			<div class="about-identity">
				<span class="about-appname">Lasterm</span>
				<span class="text-soft">{{ t(copy.tagline) }}</span>
			</div>

			<div class="about-row">
				<span class="text-soft">{{ t(copy.version) }}</span>
				<span class="about-value version-value">
					<span class="version-text">{{ versionString }}</span>
					<AppButton
						kind="quiet"
						size="small"
						icon
						:label="t(copied ? copy.copied : copy.copyVersion)"
						@click="copyVersion"
					>
						<AppIcon :name="copied ? 'check' : 'copy'" :class="{ 'text-success': copied }" />
					</AppButton>
				</span>
			</div>

			<div class="about-row">
				<span class="about-label text-soft">{{ t(copy.license) }}</span>
				<span class="about-value">AGPL-3.0-only</span>
			</div>

			<div class="about-links">
				<a
					v-for="link in links"
					:key="link.href"
					:href="link.href"
					target="_blank"
					rel="noopener noreferrer"
					class="about-link"
				>
					{{ link.text }}
					<AppIcon name="external" />
				</a>
			</div>

			<template #buttons>
				<AppButton size="large" @click="emit('close')">{{ t(copy.close) }}</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useModalFocus } from '../composables/useModalFocus.js';
import { aboutMessages as copy } from '../i18n/about-messages.js';
import { type LocalizedMessage, message } from '../i18n/messages.js';
import { useAuthStore } from '../stores/auth.js';
import { useDisplayLanguageStore } from '../stores/display-language.js';
import { hubBaseUrl } from '../utils/hub-url.js';
import { hubFetch } from '../utils/hub-fetch.js';
import { EXTERNAL_LINKS } from '../utils/external-links.js';
import AppButton from './AppButton.vue';
import AppIcon from './AppIcon.vue';
import DialogFrame from './DialogFrame.vue';

const BUILD_HASH: string = (import.meta.env['VITE_BUILD_HASH'] as string | undefined) ?? 'dev';

const props = defineProps<{
	show: boolean;
}>();

const emit = defineEmits<{
	close: [];
}>();

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const { onKeydown } = useModalFocus({
	open: () => props.show,
	root: computed(() => frame.value?.card ?? null),
	close: () => emit('close'),
	raiseOnOpen: true,
});

const authStore = useAuthStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);

const links = computed(() => [
	{ href: EXTERNAL_LINKS.website, text: t(copy.website) },
	{ href: EXTERNAL_LINKS.repository, text: 'GitHub' },
	{ href: EXTERNAL_LINKS.issues, text: t(copy.report) },
]);

// ─── Version fetch (lazy, cached) ─────────────────────────────────────

const version = ref<string | null>(null);
const fetchError = ref(false);

async function fetchVersion(): Promise<void> {
	if (version.value !== null || fetchError.value) return;
	try {
		const res = await hubFetch(`${hubBaseUrl()}/api/health`, {
			headers: { Authorization: `Bearer ${authStore.token}` },
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = (await res.json()) as { status: string; version: string; build: string };
		version.value = data.version;
	} catch {
		fetchError.value = true;
	}
}

watch(
	() => props.show,
	(visible) => {
		if (visible) void fetchVersion();
	},
);

// ─── Derived display strings ───────────────────────────────────────────

const versionString = computed(() => {
	if (fetchError.value) return t(copy.unknownVersion, { build: BUILD_HASH });
	if (version.value === null) return t(copy.loading);
	return `v${version.value} (${BUILD_HASH})`;
});

const copyText = computed(() => `Lasterm ${versionString.value}`);

// ─── Copy to clipboard ─────────────────────────────────────────────────

const copied = ref(false);

async function copyVersion(): Promise<void> {
	try {
		await navigator.clipboard.writeText(copyText.value);
		copied.value = true;
		setTimeout(() => {
			copied.value = false;
		}, 1500);
	} catch {
		// clipboard not available — silently ignore
	}
}
</script>

<style scoped>
.about-identity {
	display: flex;
	flex-direction: column;
	gap: 2px;
	margin-bottom: 16px;
}

.about-appname {
	font-size: 22px;
	font-weight: 700;
	letter-spacing: -0.3px;
}

.about-row {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 0 12px;
	min-height: 32px;
}

.version-value {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
}

.version-text {
	font-family: monospace;
	font-size: 12px;
}

.about-links {
	margin-top: 12px;
	padding-top: 8px;
	border-top: 1px solid var(--s-line);
}

.about-link {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 12px;
	padding: 7px 0;
	border-radius: 4px;
	color: var(--s-text);
	text-decoration: none;
}

.about-link:hover {
	text-decoration: underline;
}

.about-link:focus-visible {
	outline: 2px solid var(--s-mark);
	outline-offset: 2px;
}
</style>
