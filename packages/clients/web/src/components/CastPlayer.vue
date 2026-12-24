<template>
	<Teleport to="body">
		<DialogFrame
			ref="dialog"
			class="player"
			role="dialog"
			aria-modal="true"
			:aria-labelledby="undefined"
			:aria-label="text(copy.replay, { title })"
			:title="title"
			:layer="10000"
			:width="1100"
			:close-label="text(copy.close)"
			@close="emit('close')"
			@backdrop="emit('close')"
			@keydown="onKeydown"
		>
			<p v-if="error" class="player__error text-error" role="alert">{{ typeof error === "string" ? error : text(error) }}</p>
			<div v-else ref="stage" class="player__stage">
				<div ref="screen" class="player__screen" :style="{ transform: `scale(${scale})` }" />
			</div>

			<div v-if="!error" class="player__controls">
				<AppButton
					kind="quiet"
					icon
					class="player__btn"
					:label="text(playing ? copy.pause : copy.play)"
					@click="togglePlay"
				>
					<AppIcon :name="playing ? 'pause' : 'play'" />
				</AppButton>
				<div class="player__track">
					<input
						class="player__seek app-range"
						type="range"
						min="0"
						:max="total"
						step="any"
						:value="time"
						:aria-label="text(copy.position)"
						@input="onSeek"
					/>
					<span
						v-for="(m, i) in markers"
						:key="i"
						class="player__marker"
						:style="{ left: `${total > 0 ? (m.time / total) * 100 : 0}%` }"
						:title="m.label || text(copy.marker)"
					/>
				</div>
				<span class="player__time">{{ clock(time) }} / {{ clock(total) }}</span>
				<label class="player__field">
					<select class="app-field" :value="speed" :aria-label="text(copy.speed)" @change="onSpeed">
						<option v-for="s in SPEEDS" :key="s" :value="s">{{ formatCount(language.formatLocale, s) }}×</option>
					</select>
				</label>
				<label class="player__field app-check">
					<input type="checkbox" :checked="skipIdle" @change="onSkipIdle" />
					{{ text(copy.skipIdle) }}
				</label>
			</div>
		</DialogFrame>
	</Teleport>
</template>

<script setup lang="ts">
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef } from "vue";
import { useModalFocus } from "../composables/useModalFocus.js";
import { castPlayerMessages as copy } from "../i18n/cast-player-messages.js";
import { formatCount, type LocalizedMessage, message } from "../i18n/messages.js";
import { useConfigStore } from "../stores/config.js";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { useThemeStore } from "../stores/theme.js";
import { EVENT_TOO_LARGE, NOT_A_CAST, type ParsedCast, parseCastChunks } from "../utils/cast-parse.js";
import { CastPlayback } from "../utils/cast-playback.js";
import AppButton from "./AppButton.vue";
import AppIcon from "./AppIcon.vue";
import DialogFrame from "./DialogFrame.vue";

const props = defineProps<{
	/** The cast's text, chunk by chunk: the hub's export parts, or a file's stream. Never one string. */
	chunks: () => AsyncIterable<string>;
	title: string;
}>();

const emit = defineEmits<{ close: [] }>();
const language = useDisplayLanguageStore();

function text(value: LocalizedMessage, parameters?: Readonly<Record<string, string>>): string {
	return message(language.locale, value, parameters);
}

const SPEEDS = [0.5, 1, 2, 4, 8] as const;

const dialog = ref<InstanceType<typeof DialogFrame> | null>(null);
const root = computed(() => dialog.value?.card ?? null);
const stage = ref<HTMLElement | null>(null);
const screen = ref<HTMLElement | null>(null);
const error = ref<string | LocalizedMessage | null>(null);
const playing = ref(false);
const time = ref(0);
const total = ref(0);
const speed = ref(1);
const skipIdle = ref(true);
const scale = ref(1);
const markers = ref<Array<{ time: number; label: string }>>([]);
const playback = shallowRef<CastPlayback | null>(null);
let current: Terminal | null = null;
/** The callback of the write the current terminal is parsing, if any. */
let pendingWrite: (() => void) | null = null;
let observer: ResizeObserver | null = null;
/** Set when the player closes: a load still under way stops there. */
let closed = false;
let frame: number | null = null;

/** The clock and the bar follow the time played, between events too. */
function follow(): void {
	const p = playback.value;
	if (p?.isPlaying) time.value = p.currentTime;
	frame = requestAnimationFrame(follow);
}

const opened = ref(false);
const { onKeydown: modalKeydown } = useModalFocus({
	open: () => opened.value,
	root,
	close: () => emit("close"),
});

/** Space plays or pauses, except on a control, which keeps its own Space (a button, the check box, the list). */
function ownsSpace(target: EventTarget | null): boolean {
	return target instanceof HTMLElement && target.closest("button, input, select, textarea, a[href]") !== null;
}

function onKeydown(event: KeyboardEvent): void {
	if (event.key === " " && !ownsSpace(event.target)) {
		event.preventDefault();
		togglePlay();
		return;
	}
	modalKeydown(event);
}

/** Fit the terminal's drawn size into the stage, never larger than it is. */
function fit(): void {
	const el = current?.element;
	const box = stage.value;
	if (!el || !box) return;
	const w = el.offsetWidth;
	const h = el.offsetHeight;
	if (w === 0 || h === 0) return;
	scale.value = Math.min(1, box.clientWidth / w, box.clientHeight / h);
}

function newTerminal(cols: number, rows: number): Terminal {
	const profile = useConfigStore().profile;
	const colors = useThemeStore().activeTheme?.colors;
	const term = new Terminal({
		cols,
		rows,
		// A replay: nothing typed goes anywhere, and replies to replayed queries are not sent.
		disableStdin: true,
		cursorBlink: false,
		allowProposedApi: true,
		...(profile.fontSize !== undefined && { fontSize: profile.fontSize }),
		...(profile.fontFamily !== undefined && { fontFamily: profile.fontFamily }),
		scrollback: profile.scrollback ?? 5000,
		theme: colors ? useThemeStore().toXtermTheme(colors) : {},
	});
	// The same character widths as a live terminal (useTerminal.ts).
	term.loadAddon(new Unicode11Addon());
	term.unicode.activeVersion = "11";
	if (screen.value) {
		screen.value.replaceChildren();
		term.open(screen.value);
	}
	current = term;
	void nextTick(fit);
	return term;
}

function load(cast: ParsedCast): void {
	const p = new CastPlayback(cast, {
		createTerminal: (cols, rows) => {
			const term = newTerminal(cols, rows);
			return {
				write: (data, done) => {
					pendingWrite = done;
					term.write(data, () => {
						if (pendingWrite === done) pendingWrite = null;
						done();
					});
				},
				resize: (c, r) => term.resize(c, r),
				// A write still being parsed settles, so the run it belongs to (made
				// stale by a seek) ends instead of waiting on a disposed terminal.
				dispose: () => {
					const done = pendingWrite;
					pendingWrite = null;
					term.dispose();
					done?.();
				},
			};
		},
		onTerminal: () => void nextTick(fit),
		onTime: (s) => {
			time.value = s;
			// A Skip idle change made during a seek applies when it ends.
			total.value = p.totalTime;
			markers.value = p.markers();
		},
		onEnd: () => {
			playing.value = false;
		},
	});
	playback.value = p;
	// What the controls already say, chosen while the cast loaded.
	p.setSpeed(speed.value);
	p.setSkipIdle(skipIdle.value);
	total.value = p.totalTime;
	markers.value = p.markers();
	p.play();
	// A cast with no event has ended already.
	playing.value = p.isPlaying;
	frame = requestAnimationFrame(follow);
}

function togglePlay(): void {
	const p = playback.value;
	if (!p) return;
	if (p.isPlaying) p.pause();
	else p.play();
	playing.value = p.isPlaying;
	time.value = p.currentTime;
}

function onSeek(event: Event): void {
	const target = Number((event.target as HTMLInputElement).value);
	time.value = target;
	void playback.value?.seek(target);
}

function onSpeed(event: Event): void {
	speed.value = Number((event.target as HTMLSelectElement).value);
	playback.value?.setSpeed(speed.value);
}

function onSkipIdle(event: Event): void {
	skipIdle.value = (event.target as HTMLInputElement).checked;
	const p = playback.value;
	if (!p) return;
	p.setSkipIdle(skipIdle.value);
	total.value = p.totalTime;
	markers.value = p.markers();
	time.value = p.currentTime;
}

const paddedClockNumber = computed(() => new Intl.NumberFormat(language.formatLocale, {
	minimumIntegerDigits: 2,
	useGrouping: false,
}));
const clockNumber = computed(() => new Intl.NumberFormat(language.formatLocale, { useGrouping: false }));

function clock(seconds: number): string {
	const s = Math.max(0, Math.floor(seconds));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const rest = paddedClockNumber.value.format(s % 60);
	return h > 0
		? `${clockNumber.value.format(h)}:${paddedClockNumber.value.format(m)}:${rest}`
		: `${clockNumber.value.format(m)}:${rest}`;
}

/** Where the keyboard was before the player opened: it goes back there when the player closes. */
let returnTo: Element | null = null;

onMounted(async () => {
	returnTo = document.activeElement;
	opened.value = true;
	let parsed: ParsedCast | { error: string } | null;
	try {
		parsed = await parseCastChunks(props.chunks(), () => closed);
	} catch {
		if (!closed) error.value = copy.readFailed;
		return;
	}
	if (parsed === null || closed) return;
	if ("error" in parsed) {
		const reason = parsed.error ?? NOT_A_CAST;
		error.value = reason === NOT_A_CAST
			? copy.notACast
			: reason === EVENT_TOO_LARGE ? copy.eventTooLarge : reason;
		return;
	}
	await nextTick();
	if (closed) return;
	load(parsed);
	if (stage.value && typeof ResizeObserver !== "undefined") {
		observer = new ResizeObserver(fit);
		observer.observe(stage.value);
	}
});

onUnmounted(() => {
	closed = true;
	if (frame !== null) cancelAnimationFrame(frame);
	opened.value = false;
	observer?.disconnect();
	playback.value?.dispose();
	if (returnTo instanceof HTMLElement && returnTo.isConnected) returnTo.focus();
});
</script>

<style scoped>
/* The frame's card and content are drawn by the frame: reached through it. */
:deep(.player) {
	height: min(760px, 100%);
}

:deep(.player .dialog-frame__content) {
	display: flex;
	flex-direction: column;
	gap: 12px;
	padding-bottom: 14px;
}

.player__stage {
	flex: 1;
	min-height: 80px;
	overflow: hidden;
	border-radius: 8px;
	background: var(--nt-bg);
}

.player__screen {
	transform-origin: top left;
	width: max-content;
}

.player__error {
	margin: auto;
}

.player__controls {
	display: flex;
	flex-shrink: 0;
	flex-wrap: wrap;
	align-items: center;
	gap: 8px 12px;
	color: var(--s-soft);
	font-size: 12px;
}

.player__track {
	position: relative;
	display: flex;
	flex: 1 1 140px;
	align-items: center;
}

.player__seek {
	width: 100%;
}

.player__marker {
	position: absolute;
	top: -4px;
	width: 2px;
	height: 8px;
	margin-left: -1px;
	border-radius: 1px;
	background: var(--s-warning);
}

.player__time {
	font-variant-numeric: tabular-nums;
	white-space: nowrap;
}
</style>
