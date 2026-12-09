<template>
	<Teleport to="body">
		<div
			v-if="visible"
			ref="menuEl"
			class="ctx-menu"
			:style="placement.style.value"
			@click.stop
		>
			<template v-if="host?.type === 'local'">
				<button class="ctx-item" @click="onEdit">
					{{ copyLanguage(hostContextMessages.editIdentity) }}
				</button>
			</template>

			<template v-else-if="host">
				<button v-if="canStopAgent" class="ctx-item" data-action="stop-agent" @click="onStopAgent">
					{{ copyLanguage(hostContextMessages.stopDaemon) }}
				</button>
				<!-- What can be done with its connection, as it stands (#648). -->
				<button
					v-if="canConnect"
					class="ctx-item"
					data-action="connect"
					@click="onConnect"
				>
					{{ copyLanguage(hostContextMessages.connect) }}
				</button>
				<button
					v-if="canReconnect"
					class="ctx-item"
					data-action="reconnect"
					@click="onReconnect"
				>
					{{ copyLanguage(hostContextMessages.reconnect) }}
				</button>
				<button
					v-if="status === 'live'"
					class="ctx-item"
					data-action="disconnect"
					@click="onDisconnect"
				>
					{{ copyLanguage(hostContextMessages.disconnect) }}
				</button>
				<!-- An agent a hub left there, reached and kept without starting one (#701). -->
				<button
					v-if="canKeepAgent"
					class="ctx-item"
					data-action="keep-agent"
					@click="onKeepAgent"
				>
					{{ copyLanguage(hostContextMessages.keepDaemon) }}
				</button>
				<!-- An agent from before an update, kept because it holds terminals (#1185). -->
				<button
					v-if="canReplaceAgent"
					class="ctx-item"
					data-action="replace-agent"
					@click="onReplaceAgent"
				>
					{{ copyLanguage(hostContextMessages.updateAgent) }}
				</button>

				<div class="ctx-sep" />

				<button class="ctx-item" @click="onEdit">{{ copyLanguage(hostContextMessages.editHost) }}</button>
				<button class="ctx-item" data-ssh-ports @click="onSshPorts">{{ copyLanguage(hostContextMessages.ports) }}</button>
				<button class="ctx-item" @click="onDuplicate">
					{{ copyLanguage(hostContextMessages.duplicate) }}
				</button>

				<div class="ctx-sep" />

				<div
					class="ctx-item has-submenu"
					@mouseenter="showGroupSubmenu = true"
					@mouseleave="showGroupSubmenu = false"
				>
					{{ copyLanguage(hostContextMessages.moveToGroup) }}
					<span class="submenu-arrow">&#x25B8;</span>
					<div
						v-if="showGroupSubmenu"
						class="ctx-submenu"
						:class="{ 'ctx-submenu--inline': placement.scrolls.value }"
					>
						<button
							class="ctx-item"
							:class="{ active: !host.hostGroupId }"
							@click="moveToGroup(null)"
						>
							{{ copyLanguage(hostContextMessages.ungrouped) }}
						</button>
						<button
							v-for="g in groups"
							:key="g.id"
							class="ctx-item"
							:class="{ active: host.hostGroupId === g.id }"
							@click="moveToGroup(g.id)"
						>
							{{ g.name }}
						</button>
						<div class="ctx-sep" />
						<button class="ctx-item" @click="onNewGroup">
							{{ copyLanguage(hostContextMessages.newGroup) }}
						</button>
					</div>
				</div>

				<div class="ctx-sep" />

				<button class="ctx-item ctx-item--danger" @click="onDelete">
					{{ copyLanguage(hostContextMessages.delete) }}
				</button>
			</template>
		</div>
	</Teleport>
</template>

<script setup lang="ts">
import { message, type LocalizedMessage } from "../i18n/messages.js";
import { hostContextMessages } from "../i18n/host-context-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useMenuPlacement } from "../composables/useMenuPlacement.js";
import { useHostsStore } from "../stores/hosts.js";
import { toastRefusal } from "../utils/hub-answer.js";

const language = useDisplayLanguageStore();
const copyLanguage = (key: LocalizedMessage) => message(language.locale, key);

const props = defineProps<{
	visible: boolean;
	hostId: string;
	x: number;
	y: number;
}>();

const emit = defineEmits<{
	(e: "close"): void;
	(e: "edit", hostId: string): void;
	(e: "ssh-ports", hostId: string): void;
	(e: "delete", hostId: string): void;
	(e: "connect", hostId: string): void;
	(e: "reconnect", hostId: string): void;
	(e: "disconnect", hostId: string): void;
	(e: "stop-agent", hostId: string): void;
	(e: "keep-agent", hostId: string): void;
	(e: "replace-agent", hostId: string): void;
	(e: "new-group", hostId: string): void;
}>();

const hostsStore = useHostsStore();
const menuEl = ref<HTMLElement | null>(null);
const showGroupSubmenu = ref(false);
const placement = useMenuPlacement({
	open: () => props.visible,
	menu: menuEl,
	x: () => props.x,
	y: () => props.y,
});

const host = computed(() =>
	hostsStore.hosts.find((h) => h.id === props.hostId) ?? null,
);

const status = computed(() => hostsStore.getHostStatus(props.hostId));

/** Nothing connected: never, or its user disconnected it. */
const canConnect = computed(() => status.value === "offline" || status.value === "disconnected");

/** A connection up, being reached, or lost: close it and open it again. */
const canReconnect = computed(
	() => status.value === "live" || status.value === "reconnecting" || status.value === "error",
);

const canStopAgent = computed(() => host.value?.type === "ssh" && status.value === "live" && hostsStore.isConnectedThroughRemoteDaemon(props.hostId));

/**
 * A host not set to keep an agent, whose system is known (a Windows one is
 * reached through the relay, #755), with no agent connected (never,
 * disconnected, lost or being reached): a daemon a hub left there may still
 * run (#701).
 */
const canKeepAgent = computed(
	() =>
		host.value?.type === "ssh" &&
		host.value.os !== null &&
		host.value.os !== undefined &&
		host.value.sshRemoteDaemon !== true &&
		!hostsStore.isHostConnected(props.hostId),
);

/** An SSH host served by an agent older than the hub's (#1185). */
const canReplaceAgent = computed(
	() => host.value?.type === "ssh" && hostsStore.getOutdatedAgent(props.hostId) !== null,
);

const groups = computed(() => hostsStore.getHostGroups());

// ── Click-outside close ──────────────────────────────────────────────────

function onClickOutside(event: MouseEvent): void {
	if (menuEl.value && !menuEl.value.contains(event.target as Node)) {
		emit("close");
	}
}

onMounted(() => {
	document.addEventListener("mousedown", onClickOutside, true);
});

onUnmounted(() => {
	document.removeEventListener("mousedown", onClickOutside, true);
});

// ── Action handlers ──────────────────────────────────────────────────────

function onEdit(): void {
	if (host.value) {
		emit("edit", host.value.id);
	}
	emit("close");
}

function onDelete(): void {
	if (host.value) {
		emit("delete", host.value.id);
	}
	emit("close");
}

function onSshPorts(): void {
	if (host.value?.type === "ssh") emit("ssh-ports", host.value.id);
	emit("close");
}

function onConnect(): void {
	if (host.value) {
		emit("connect", host.value.id);
	}
	emit("close");
}

function onReconnect(): void {
	if (host.value) {
		emit("reconnect", host.value.id);
	}
	emit("close");
}

function onStopAgent(): void {
	if (host.value) emit("stop-agent", host.value.id);
	emit("close");
}

function onKeepAgent(): void {
	if (host.value) emit("keep-agent", host.value.id);
	emit("close");
}

function onReplaceAgent(): void {
	if (host.value) emit("replace-agent", host.value.id);
	emit("close");
}

function onDisconnect(): void {
	if (host.value) {
		emit("disconnect", host.value.id);
	}
	emit("close");
}

// A menu has no place to say why the hub refused: a toast does (#734).

async function onDuplicate(): Promise<void> {
	if (host.value && (await toastRefusal(hostsStore.duplicateHost(host.value.id)))) {
		await hostsStore.fetchHosts();
	}
	emit("close");
}

async function moveToGroup(groupId: string | null): Promise<void> {
	if (!host.value) return;
	await toastRefusal(hostsStore.moveHostToGroup(host.value.id, groupId));
	showGroupSubmenu.value = false;
	emit("close");
}

function onNewGroup(): void {
	if (host.value) {
		emit("new-group", host.value.id);
	}
	emit("close");
}
</script>

<style scoped>
.ctx-menu {
	position: fixed;
	z-index: 9999;
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 6px;
	padding: 4px 0;
	min-width: 200px;
	box-shadow: var(--nt-shadow);
}

.ctx-item {
	display: flex;
	align-items: center;
	width: 100%;
	padding: 6px 12px;
	font-size: 12px;
	font-family: inherit;
	color: var(--nt-fg);
	background: transparent;
	border: none;
	cursor: pointer;
	text-align: left;
	transition: background 0.08s;
	position: relative;
}

.ctx-item:hover:not(:disabled) {
	background: var(--nt-tab-hover);
}

.ctx-item:disabled {
	opacity: 0.4;
	pointer-events: none;
}

.ctx-item--danger {
	color: var(--nt-red, #e06c75);
}

.ctx-item--danger:hover {
	background: rgba(224, 108, 117, 0.12);
}

.ctx-item.active {
	color: var(--nt-accent);
}

.ctx-sep {
	border-top: 1px solid var(--nt-border);
	margin: 4px 0;
}

.has-submenu {
	cursor: default;
}

.submenu-arrow {
	margin-left: auto;
	font-size: 10px;
	opacity: 0.6;
}

.ctx-submenu {
	position: absolute;
	left: 100%;
	top: -4px;
	background: var(--nt-bg);
	border: 1px solid var(--nt-border);
	border-radius: 6px;
	padding: 4px 0;
	min-width: 160px;
	box-shadow: var(--nt-shadow);
}

/* In a menu that scrolls, the groups are listed in its flow: beside it they would be cut off. */
.ctx-submenu--inline {
	position: static;
	min-width: 0;
	border: none;
	border-radius: 0;
	box-shadow: none;
	padding: 0 0 0 12px;
}
</style>
