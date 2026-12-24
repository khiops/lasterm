<template>
	<svg class="app-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
		<path v-for="(d, i) in PATHS[name]" :key="i" :d="d" />
	</svg>
</template>

<script setup lang="ts">
import { type AppIconName, PATHS } from "../utils/app-icons.js";

/** A line drawing in the colour of the text around it. */
defineProps<{ name: AppIconName }>();
</script>

<style scoped>
.app-icon {
	width: 14px;
	height: 14px;
	flex-shrink: 0;
	fill: none;
	stroke: currentColor;
	stroke-width: 2;
	stroke-linecap: round;
	stroke-linejoin: round;
}
</style>
