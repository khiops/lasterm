<template>
	<Teleport to="body">
		<DialogFrame
			v-if="visible"
			ref="frame"
			class="delete-host-modal"
			role="alertdialog"
			aria-modal="true"
			aria-describedby="delete-host-question"
			:title="t(copy.deleteHost)"
			:layer="10000"
			:width="440"
			@backdrop="$emit('close')"
			@keydown="onKeydown"
		>
			<p id="delete-host-question" class="confirm-text">
				{{ deleteQuestion[0] }}<strong>{{ hostLabel }}</strong>{{ deleteQuestion[1] }}
			</p>
			<template v-if="consent">
				<p class="warning-text text-warning">{{ warningText }}</p>
				<p id="delete-host-typing" class="typing-text">{{ confirmPrompt[0] }}<strong>{{ hostLabel }}</strong>{{ confirmPrompt[1] }}</p>
				<input
					v-model="confirmText"
					type="text"
					class="field-input app-field"
					aria-labelledby="delete-host-typing"
					:placeholder="hostLabel"
				/>
			</template>
			<p
				v-if="deleteError"
				:key="deleteError"
				class="action-error text-error"
				role="alert"
				@vue:mounted="showError"
			>{{ deleteError }}</p>

			<template #buttons>
				<AppButton size="large" class="delete-host-cancel" @click="$emit('close')">
					{{ t(dialogActions.cancel) }}
				</AppButton>
				<AppButton
					size="large"
					kind="danger"
					class="btn-danger"
					:disabled="submitting || (consent !== null && confirmText !== hostLabel)"
					@click="onDelete"
				>
					{{ t(copy.delete) }}
				</AppButton>
			</template>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, type VNode, watch } from "vue";
import { giveLostKeyboardBack, useModalFocus } from "../composables/useModalFocus.js";
import { confirmationMessages as copy } from "../i18n/confirmation-messages.js";
import { dialogActions } from "../i18n/dialog-messages.js";
import { formatCount, isSingular, type LocalizedMessage, message } from "../i18n/messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { type HostDeleteAnswer, useHostsStore } from "../stores/hosts.js";
import { whyRefused } from "../utils/hub-answer.js";
import AppButton from "./AppButton.vue";
import DialogFrame from "./DialogFrame.vue";

const props = defineProps<{
	visible: boolean;
	hostId: string;
}>();

const emit = defineEmits<{
	(e: "close"): void;
	(e: "deleted"): void;
}>();

const frame = ref<InstanceType<typeof DialogFrame> | null>(null);
const dialogEl = computed(() => frame.value?.card ?? null);
const { onKeydown } = useModalFocus({
	open: () => props.visible,
	root: dialogEl,
	close: () => emit("close"),
	initial: () => dialogEl.value?.querySelector<HTMLElement>(".delete-host-cancel") ?? null,
	raiseOnOpen: true,
});

const hostsStore = useHostsStore();
const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage, params?: Readonly<Record<string, string>>) =>
	message(language.locale, key, params);
const confirmText = ref("");
const consent = ref<{ terminals: number; unreachable: number } | null>(null);
const submitting = ref(false);
let opening = 0;
/** Why the hub did not delete the host, or that it did not answer (#734). */
const deleteError = ref<string | null>(null);

const host = computed(() =>
	hostsStore.hosts.find((h) => h.id === props.hostId) ?? null,
);

// An older opening's successful delete can remove the cached row while this one is open.
const openingLabel = ref(host.value?.label ?? "");
const hostLabel = computed(() => host.value?.label ?? openingLabel.value);
const deleteQuestion = computed(() => t(copy.deleteAsk).split("{host}"));
const confirmPrompt = computed(() => t(copy.typeToConfirm).split("{host}"));

const warningText = computed(() => {
	if (!consent.value) return "";
	const { terminals, unreachable } = consent.value;
	const one = isSingular(language.locale, terminals);
	const active = t(one ? copy.activeOne : copy.activeMany, {
		count: formatCount(language.formatLocale, terminals),
		host: hostLabel.value,
	});
	if (unreachable > 0) {
		const warning = t(one ? copy.unreachableOne : copy.unreachableMany, { active });
		const connect = t(one ? copy.connectOne : copy.connectMany, { host: hostLabel.value });
		return host.value?.type === "ssh" ? `${warning} ${connect}` : warning;
	}
	return t(copy.endWarning, { active, action: t(one ? copy.askEndOne : copy.askEndMany) });
});

// Reset confirm text and the last refusal when modal opens/closes or host changes
watch(
	() => [props.visible, props.hostId],
	() => {
		opening++;
		openingLabel.value = host.value?.label ?? "";
		confirmText.value = "";
		deleteError.value = null;
		consent.value = null;
		submitting.value = false;
	},
);

/** A refusal comes under what scrolls: bring it into view. */
function showError({ el }: VNode): void {
	(el as HTMLElement).scrollIntoView({ block: "nearest" });
}

/** Delete the host, or stay open and say why the hub did not. */
async function onDelete(): Promise<void> {
	if (submitting.value || (consent.value !== null && confirmText.value !== hostLabel.value)) return;
	const hostId = props.hostId;
	const sentFrom = opening;
	const force = consent.value !== null;
	// Disabled meanwhile, it loses the keyboard.
	const had = document.activeElement;
	deleteError.value = null;
	submitting.value = true;
	let answer: HostDeleteAnswer | undefined;
	const reason = await whyRefused(
		hostsStore.deleteHost(hostId, { force }).then((value) => {
			answer = value;
			return value;
		}),
		language.locale,
	);
	if (hostId !== props.hostId || sentFrom !== opening || !props.visible) return;
	submitting.value = false;
	if (
		!force && answer && !answer.ok && answer.status === 409 &&
		answer.code === "TERMINALS_WOULD_END" && typeof answer.terminals === "number"
	) {
		consent.value = { terminals: answer.terminals, unreachable: answer.unreachable ?? 0 };
		deleteError.value = null;
		// "Delete" waits for the name, which is what to type now.
		void nextTick(() => giveLostKeyboardBack(dialogEl.value?.querySelector("input") ?? null));
		return;
	}
	deleteError.value = reason;
	if (reason !== null) {
		void nextTick(() => giveLostKeyboardBack(had));
		return;
	}
	emit("deleted");
	emit("close");
}
</script>

<style scoped>
.confirm-text,
.warning-text,
.typing-text {
	margin: 0 0 12px;
}

.confirm-text,
.typing-text {
	color: var(--s-soft);
}

.confirm-text strong,
.typing-text strong {
	color: var(--s-text);
	font-weight: 600;
}

.typing-text {
	margin-bottom: 6px;
}

.confirm-text:last-child {
	margin-bottom: 0;
}

.field-input {
	width: 100%;
	height: 36px;
	font-size: 13px;
}

.action-error {
	margin: 12px 0 0;
}
</style>
