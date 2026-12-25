<template>
	<AppMenu class="ctx-menu" :open="visible" :x="x" :y="y" :label="label" @close="emit('close')">
		<AppMenuItem :disabled="!activeChannelId" @choose="say('rename')">{{ t(copy.rename) }}</AppMenuItem>
		<AppMenuItem :disabled="!activeChannelId || !isCustomTitle" @choose="say('reset-title')">
			{{ t(copy.resetDynamic) }}
		</AppMenuItem>

		<hr />

		<AppMenuItem :disabled="!activeChannelId" @choose="say('configure-command')">
			{{ t(copy.configureCommand) }}
		</AppMenuItem>
		<AppMenuItem :disabled="!activeChannelId" @choose="say('set-welcome')">
			{{ t(isWelcome ? copy.unsetWelcome : copy.setWelcome) }}
		</AppMenuItem>

		<hr />

		<AppMenuItem :disabled="!activeChannelId" @choose="say('split-right')">
			{{ t(terminalMessages.splitRight) }}
		</AppMenuItem>
		<AppMenuItem :disabled="!activeChannelId" @choose="say('split-down')">
			{{ t(terminalMessages.splitDown) }}
		</AppMenuItem>

		<hr />

		<AppMenuItem :disabled="!tab" @choose="emit('close-tab', tabIndex)">
			{{ t(appMessages.close) }}
		</AppMenuItem>
		<AppMenuItem :disabled="!closes.others" @choose="emit('close-others', tabIndex)">
			{{ t(copy.closeOthers) }}
		</AppMenuItem>
		<AppMenuItem :disabled="!closes.toRight" @choose="emit('close-to-right', tabIndex)">
			{{ t(copy.closeRight) }}
		</AppMenuItem>
		<AppMenuItem :disabled="!closes.all" @choose="emit('close-all')">{{ t(copy.closeAll) }}</AppMenuItem>
	</AppMenu>
</template>

<script setup lang="ts">
import type { Tab } from "../composables/useLayout.js";
import { appMessages } from "../i18n/app-messages.js";
import { type LocalizedMessage, message } from "../i18n/messages.js";
import { terminalMessages } from "../i18n/terminal-messages.js";
import { terminalNavigationMessages as copy } from "../i18n/terminal-navigation-messages.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import AppMenu from "./AppMenu.vue";
import AppMenuItem from "./AppMenuItem.vue";

const language = useDisplayLanguageStore();
const t = (key: LocalizedMessage) => message(language.locale, key);

const props = defineProps<{
	visible: boolean;
	x: number;
	y: number;
	/** The tab's name, which the menu is announced by. */
	label: string;
	tab: Tab | null;
	/** The channelId of the active pane in the tab (resolved by parent). */
	activeChannelId: string | null;
	tabIndex: number;
	/** Whether each entry that closes several tabs has one to close. */
	closes: { others: boolean; toRight: boolean; all: boolean };
	isWelcome: boolean;
	isCustomTitle: boolean;
}>();

const emit = defineEmits<{
	close: [];
	rename: [channelId: string];
	"reset-title": [channelId: string];
	"close-tab": [index: number];
	"close-others": [index: number];
	"close-to-right": [index: number];
	"close-all": [];
	"split-right": [channelId: string];
	"split-down": [channelId: string];
	"set-welcome": [channelId: string];
	"configure-command": [channelId: string];
}>();

/** Say what was chosen, for the terminal of the tab's active pane. */
function say(
	what: "rename" | "reset-title" | "split-right" | "split-down" | "set-welcome" | "configure-command",
): void {
	if (props.tab === null || props.activeChannelId === null) return;
	(emit as (event: string, channelId: string) => void)(what, props.activeChannelId);
}
</script>
