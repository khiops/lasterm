<template>
	<div class="tint-preview surface-card" :style="borderStyle">
		<EnvironmentBanner
			v-if="bannerText"
			:text="bannerText"
			:bg-color="visualProfile.banner.bgColor"
			:text-color="visualProfile.banner.textColor"
		/>
		<!-- A drawing: only the banner says something the fields do not. -->
		<div class="tint-preview__terminal" aria-hidden="true">
			<div>$ ls</div>
			<div>app&nbsp; logs&nbsp; README.md</div>
			<div>$</div>
			<div v-if="tintStyle" class="tint-preview__tint" :style="tintStyle" />
		</div>
	</div>
</template>

<script setup lang="ts">
import type { Host, VisualProfile } from "@lasterm/shared";
import { computed, toRef } from "vue";
import { useVisualProfile } from "../composables/useVisualProfile.js";
import EnvironmentBanner from "./EnvironmentBanner.vue";

/**
 * A small pane wearing a visual profile, on the active theme's terminal colours: banner, border
 * and tint, worked out by what a pane works them out with. `host` and `groupName` are what the
 * banner's variables stand for.
 */
const props = defineProps<{
	profile: VisualProfile;
	host: Host;
	groupName: string | null;
}>();

const { profile: visualProfile, bannerText, borderStyle, tintStyle } = useVisualProfile(
	computed(() => ({
		...props.host,
		profileJson: JSON.stringify({ visualProfile: props.profile }),
	})),
	toRef(props, "groupName"),
);
</script>

<style scoped>
.tint-preview {
	border: 1px solid var(--s-line);
	border-radius: 10px;
	overflow: hidden;
	/* The terminal's ground, and its text where that reads there: else the least change of it. */
	background: var(--s-ground);
	color: var(--s-text);
	font-family: "Consolas", "Liberation Mono", monospace;
	font-size: 11px;
	line-height: 1.5;
}

.tint-preview__terminal {
	position: relative;
	padding: 8px 10px;
}

.tint-preview__tint {
	position: absolute;
	inset: 0;
	pointer-events: none;
}
</style>
