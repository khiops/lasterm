<template>
	<AppMenu
		class="ctx-menu"
		:open="visible"
		:x="x"
		:y="y"
		:label="host?.label ?? ''"
		@close="emit('close')"
	>
		<AppMenuItem v-if="host?.type === 'local'" @choose="emit('edit', host.id)">
			{{ copyLanguage(hostContextMessages.editIdentity) }}
		</AppMenuItem>

		<template v-else-if="host">
			<AppMenuItem v-if="canStopAgent" danger data-action="stop-agent" @choose="emit('stop-agent', host.id)">
				{{ copyLanguage(hostContextMessages.stopDaemon) }}
			</AppMenuItem>
			<!-- What can be done with its connection, as it stands (#648). -->
			<AppMenuItem v-if="canConnect" data-action="connect" @choose="emit('connect', host.id)">
				{{ copyLanguage(hostContextMessages.connect) }}
			</AppMenuItem>
			<AppMenuItem v-if="canReconnect" data-action="reconnect" @choose="emit('reconnect', host.id)">
				{{ copyLanguage(hostContextMessages.reconnect) }}
			</AppMenuItem>
			<AppMenuItem
				v-if="status === 'live'"
				data-action="disconnect"
				@choose="emit('disconnect', host.id)"
			>
				{{ copyLanguage(hostContextMessages.disconnect) }}
			</AppMenuItem>
			<!-- An agent a hub left there, reached and kept without starting one (#701). -->
			<AppMenuItem v-if="canKeepAgent" data-action="keep-agent" @choose="emit('keep-agent', host.id)">
				{{ copyLanguage(hostContextMessages.keepDaemon) }}
			</AppMenuItem>
			<!-- An agent from before an update, kept because it holds terminals (#1185). -->
			<AppMenuItem
				v-if="canReplaceAgent"
				data-action="replace-agent"
				@choose="emit('replace-agent', host.id)"
			>
				{{ copyLanguage(hostContextMessages.updateAgent) }}
			</AppMenuItem>

			<hr />

			<AppMenuItem @choose="emit('edit', host.id)">
				{{ copyLanguage(hostContextMessages.editHost) }}
			</AppMenuItem>
			<AppMenuItem data-ssh-ports @choose="onSshPorts">
				{{ copyLanguage(hostContextMessages.ports) }}
			</AppMenuItem>
			<AppMenuItem @choose="onDuplicate">
				{{ copyLanguage(hostContextMessages.duplicate) }}
			</AppMenuItem>

			<hr />

			<AppSubmenu :label="copyLanguage(hostContextMessages.moveToGroup)">
				<AppMenuItem :checked="!host.hostGroupId" @choose="moveToGroup(null)">
					{{ copyLanguage(hostContextMessages.ungrouped) }}
				</AppMenuItem>
				<AppMenuItem
					v-for="g in groups"
					:key="g.id"
					:checked="host.hostGroupId === g.id"
					@choose="moveToGroup(g.id)"
				>
					{{ g.name }}
				</AppMenuItem>
				<hr />
				<AppMenuItem @choose="emit('new-group', host.id)">
					{{ copyLanguage(hostContextMessages.newGroup) }}
				</AppMenuItem>
			</AppSubmenu>

			<hr />

			<AppMenuItem danger @choose="emit('delete', host.id)">
				{{ copyLanguage(hostContextMessages.delete) }}
			</AppMenuItem>
		</template>
	</AppMenu>
</template>

<script setup lang="ts">
import { message, type LocalizedMessage } from "../i18n/messages.js";
import { hostContextMessages } from "../i18n/host-context-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { computed, watch } from "vue";
import { useHostsStore } from "../stores/hosts.js";
import { toastRefusal } from "../utils/hub-answer.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";
import AppSubmenu from "./AppSubmenu.vue";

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
const host = computed(() =>
	hostsStore.hosts.find((h) => h.id === props.hostId) ?? null,
);

// Its host gone, the menu closes rather than stay empty.
watch(
	() => props.visible && host.value === null,
	(gone) => {
		if (gone) emit("close");
	},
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

// ── Entries that do more than say what was chosen ─────────────────────────
//
// The menu has closed: an answer that comes later touches no menu, and a toast says why the hub
// refused (#734).

function onSshPorts(): void {
	if (host.value?.type === "ssh") emit("ssh-ports", host.value.id);
}

async function onDuplicate(): Promise<void> {
	// The hub tells every window of the new host, this one too, and the list is read again then.
	if (host.value) await toastRefusal(hostsStore.duplicateHost(host.value.id));
}

async function moveToGroup(groupId: string | null): Promise<void> {
	if (host.value) await toastRefusal(hostsStore.moveHostToGroup(host.value.id, groupId));
}
</script>
