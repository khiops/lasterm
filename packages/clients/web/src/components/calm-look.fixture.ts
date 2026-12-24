/**
 * Test-only: the window's colours as a browser draws them (#1378), and the themes they are
 * checked in: the bundled ones, and three a user could write that no fixed mix of colours survives.
 */
import { BUNDLED_THEMES, type LastermTheme } from "@lasterm/shared";
import { expect } from "vitest";
import { cdp, page, userEvent } from "vitest/browser";
import { contrastRatio, TEXT_CONTRAST_AA } from "../stores/theme.js";

export type Rgb = [number, number, number];

const MOCHA = BUNDLED_THEMES["catppuccin-mocha"] as LastermTheme;
const {
	badgeInfo: _info,
	badgeWarning: _warning,
	badgeSuccess: _success,
	badgeDanger: _danger,
	...MOCHA_UI
} = MOCHA.ui;

const awkward = (
	name: string,
	type: LastermTheme["type"],
	colors: Partial<LastermTheme["colors"]>,
	ui: Partial<LastermTheme["ui"]>,
): LastermTheme => ({
	...MOCHA,
	name,
	type,
	colors: { ...MOCHA.colors, ...colors },
	ui: { ...MOCHA_UI, ...ui },
});

/** Text and grounds all alike; text, ground and card in clashing colours; colours with an alpha. */
export const AWKWARD_THEMES: Record<string, LastermTheme> = {
	"user-midgrey": awkward(
		"user-midgrey",
		"dark",
		{ foreground: "#8f8f8f", background: "#757575", green: "#6f7f6f", yellow: "#8a8a60" },
		{
			sidebar: "#707070",
			hostRail: "#ff0000",
			tabBar: "#00ff00",
			border: "#757575",
			accent: "#7a7a90",
			badge: "#8a6f6f",
		},
	),
	"user-split": awkward(
		"user-split",
		"light",
		{ foreground: "#444400", background: "#ffff66" },
		{
			sidebar: "#220044",
			sidebarText: "#442266",
			hostRail: "#ffffff",
			tabBar: "#ff00ff",
			accent: "#ffee00",
			badge: "#ff8800",
		},
	),
	"user-alpha": awkward(
		"user-alpha",
		"dark",
		{ foreground: "#dddddd00", background: "#10101080" },
		{ sidebar: "#20202040", accent: "#66aaff80" },
	),
};

export const EVERY_THEME: Record<string, LastermTheme> = { ...BUNDLED_THEMES, ...AWKWARD_THEMES };

/** Every colour written in a computed value, with its alpha. */
export function coloursIn(css: string): Array<[...Rgb, number]> {
	const found: Array<[...Rgb, number]> = [];
	for (const m of css.matchAll(
		/rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)|color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+))?\)/g,
	)) {
		found.push(
			m[1] !== undefined
				? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 1)]
				: [Number(m[5]) * 255, Number(m[6]) * 255, Number(m[7]) * 255, Number(m[8] ?? 1)],
		);
	}
	return found;
}

export function over(top: readonly number[], under: Rgb): Rgb {
	const alpha = top[3] ?? 1;
	return [0, 1, 2].map((i) => (top[i] ?? 0) * alpha + (under[i] ?? 0) * (1 - alpha)) as Rgb;
}

/**
 * What `el` is drawn on: its own background over each ancestor's, down to the first opaque one. A
 * background image counts when it is a wash, one colour from end to end.
 */
export function drawnGround(el: Element | null): Rgb {
	const layers: Array<[...Rgb, number]> = [];
	for (let at = el; at !== null; at = at.parentElement) {
		const style = getComputedStyle(at);
		for (const image of style.backgroundImage.split("linear-gradient(").slice(1)) {
			const wash = coloursIn(image);
			if (new Set(wash.map(String)).size !== 1) throw new Error("a gradient, not a wash");
			layers.push(...wash.slice(0, 1));
		}
		const own = coloursIn(style.backgroundColor)[0];
		if (own === undefined) throw new Error(`cannot read the background ${style.backgroundColor}`);
		if (own[3] > 0) layers.push(own);
		if (own[3] === 1) break;
	}
	const base = layers.pop();
	if (base === undefined || base[3] !== 1) throw new Error("no opaque ground under the element");
	return layers
		.reverse()
		.reduce<Rgb>((ground, layer) => over(layer, ground), [base[0], base[1], base[2]]);
}

/** What the page shows, read back from the screen: the colour drawn at a point of it, in CSS pixels. */
export async function pixels(): Promise<(x: number, y: number) => Rgb> {
	const image = new Image();
	image.src = `data:image/png;base64,${await page.screenshot({ save: false })}`;
	await image.decode();
	const canvas = document.createElement("canvas");
	canvas.width = image.width;
	canvas.height = image.height;
	const context = canvas.getContext("2d");
	if (context === null) throw new Error("no canvas");
	context.drawImage(image, 0, 0);
	const scale = image.width / window.innerWidth;
	return (x, y) => {
		const [r, g, b] = context.getImageData(
			Math.floor((x + 0.5) * scale),
			Math.floor((y + 0.5) * scale),
			1,
			1,
		).data;
		return [r ?? 0, g ?? 0, b ?? 0];
	};
}

/**
 * How opaque the page is at each point, over whatever is behind the window, and its own colour
 * there: read over black, then over white. Two layers of 60 % give 0.84, not 0.6.
 */
export async function layersAt(
	points: Record<string, [number, number]>,
): Promise<Record<string, { alpha: number; colour: Rgb }>> {
	const behind = document.documentElement;
	const before = behind.style.background;
	const body = document.body.style.background;
	document.body.style.background = "transparent";
	behind.style.background = "#000000";
	const onBlack = await pixels();
	behind.style.background = "#ffffff";
	const onWhite = await pixels();
	behind.style.background = before;
	document.body.style.background = body;
	return Object.fromEntries(
		Object.entries(points).map(([name, [x, y]]) => {
			const dark = onBlack(x, y);
			const alpha = 1 - (onWhite(x, y)[1] - dark[1]) / 255;
			return [name, { alpha, colour: dark.map((c) => c / alpha) as Rgb }];
		}),
	);
}

/** Whether two colours are the same on screen, a step or two of rounding apart. */
export const sameColour = (a: Rgb, b: Rgb, apart = 2): boolean =>
	a.every((c, i) => Math.abs(c - (b[i] ?? 0)) <= apart);

/** The colour of an element's text, as the browser computes it. */
function textColour(el: Element, pseudo?: string): [number, number, number, number] {
	const { color } = getComputedStyle(el, pseudo);
	const colour = coloursIn(color)[0];
	if (colour === undefined) throw new Error(`cannot read the colour ${color}`);
	return colour;
}

/** A colour of the theme, or of the surface `within` is on, by the name of its variable. */
export function themeColour(name: string, within: Element = document.body): Rgb {
	const probe = document.createElement("i");
	probe.style.color = `var(${name})`;
	within.appendChild(probe);
	const [r, g, b] = textColour(probe);
	probe.remove();
	return [r, g, b];
}

/** One of the washes or grounds of the surface `within` is on, as a background the browser computes. */
export function washOf(name: string, within: Element): string {
	const probe = document.createElement("i");
	probe.style.background = `var(${name})`;
	within.append(probe);
	const colour = getComputedStyle(probe).backgroundColor;
	probe.remove();
	return colour;
}

/** The contrast of a text on what it is drawn on, with every opacity over it. */
export function textContrast(el: Element, pseudo?: string): number {
	const [r, g, b, alpha] = textColour(el, pseudo);
	let opacity = alpha * (pseudo === undefined ? 1 : Number(getComputedStyle(el, pseudo).opacity));
	for (let at: Element | null = el; at !== null; at = at.parentElement)
		opacity *= Number(getComputedStyle(at).opacity);
	const ground = drawnGround(el);
	return contrastRatio(over([r, g, b, opacity], ground), ground);
}

/** The elements within `el`, itself included, that write a text of their own on screen. */
export function textsIn(el: Element): Element[] {
	return [el, ...el.querySelectorAll("*")].filter(
		(at) =>
			[...at.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim() !== "") &&
			at.checkVisibility({ visibilityProperty: true }) &&
			at.getClientRects().length > 0 &&
			!at.classList.contains("visually-hidden"),
	);
}

/** What is typed or chosen in each field within `el`, and what an empty one shows, read as a text is. */
export function fieldContrasts(el: Element): Array<[what: string, contrast: number]> {
	return [
		...el.querySelectorAll<HTMLInputElement>('.app-field:is(input:not([type="color"]), select)'),
	].map((field) =>
		field.value === "" && field.matches("input")
			? [`placeholder ${field.placeholder}`, textContrast(field, "::placeholder")]
			: [`typed ${field.value}`, textContrast(field)],
	);
}

/** All of `el` is inside the window, and nothing covers its middle or cuts its text. */
export function inView(el: Element, what: string): void {
	const box = el.getBoundingClientRect();
	expect(box.width * box.height, `${what} is drawn`).toBeGreaterThan(0);
	expect(box.left, `${what}, left`).toBeGreaterThanOrEqual(0);
	expect(box.top, `${what}, top`).toBeGreaterThanOrEqual(0);
	expect(box.right, `${what}, right`).toBeLessThanOrEqual(window.innerWidth);
	expect(box.bottom, `${what}, bottom`).toBeLessThanOrEqual(window.innerHeight);
	const middle = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
	expect(el.contains(middle), `${what} is not covered`).toBe(true);
	expect(el.scrollWidth, `${what} is not cut`).toBeLessThanOrEqual(el.clientWidth + 1);
}

async function mouse(
	type: "mousePressed" | "mouseReleased" | "mouseMoved",
	el: Element | null,
	{ aside = 0, held = type === "mousePressed" } = {},
) {
	// The page under test is a frame of the runner's, which may scale it to fit.
	const frame = window.frameElement?.getBoundingClientRect();
	const scale = frame === undefined ? 1 : frame.width / window.innerWidth;
	const box = el?.getBoundingClientRect();
	const at = {
		x: box === undefined ? 0 : (frame?.left ?? 0) + (box.left + box.width / 2 + aside) * scale,
		y: box === undefined ? 0 : (frame?.top ?? 0) + (box.top + box.height / 2) * scale,
	};
	await cdp().send("Input.dispatchMouseEvent", {
		type,
		...at,
		button: type === "mouseMoved" && !held ? "none" : "left",
		buttons: held ? 1 : 0,
		clickCount: type === "mouseMoved" ? 0 : 1,
	});
}

/**
 * Run `read` with `el` at rest, under the pointer, then pressed unless `press` is off; the press
 * ends away from it, so that it clicks nothing.
 */
export async function inEachState(
	el: Element,
	read: (state: "at rest" | "hovered" | "pressed") => void | Promise<void>,
	{ press = true } = {},
): Promise<void> {
	el.scrollIntoView({ block: "nearest", inline: "nearest" });
	await mouse("mouseMoved", null);
	await read("at rest");
	try {
		await mouse("mouseMoved", el);
		if (!el.matches(":hover")) throw new Error("the pointer is not over the element");
		await read("hovered");
		if (!press) return;
		await mouse("mousePressed", el);
		if (!el.matches(":active")) throw new Error("the element is not pressed");
		await read("pressed");
	} finally {
		await mouse("mouseMoved", null);
		if (press) await mouse("mouseReleased", null);
	}
}

/** Run `read` while `el` is dragged, the pointer `aside` pixels to its right. */
export async function whileDragged(
	el: Element,
	aside: number,
	read: () => void | Promise<void>,
): Promise<void> {
	await mouse("mouseMoved", el);
	await mouse("mousePressed", el);
	const start = el.getBoundingClientRect().left;
	try {
		await mouse("mouseMoved", el, { aside, held: true });
		await read();
	} finally {
		await mouse("mouseReleased", el, { aside: aside - (el.getBoundingClientRect().left - start) });
		await mouse("mouseMoved", null);
	}
}

/** No transition, so that a state reads as it settles. */
export function withoutTransitions(): HTMLStyleElement {
	const style = document.createElement("style");
	style.textContent =
		"*, *::before, *::after { transition: none !important; animation: none !important; }";
	document.head.appendChild(style);
	return style;
}

/** WCAG's 3:1, which a disabled entry has here. */
const DISABLED_CONTRAST = 3;

/** Every text of a menu's own entries reads in each state, with and without the keyboard. */
export async function everyEntryReads(of: HTMLElement): Promise<void> {
	const entries = [...of.querySelectorAll<HTMLElement>(".app-menu-item")];
	expect(entries.length).toBeGreaterThan(1);
	for (const entry of entries) {
		const off = entry.matches(":disabled");
		const other = entries.find((el) => el !== entry && !el.matches(":disabled")) as HTMLElement;
		const written = textsIn(entry);
		expect(written.length).toBeGreaterThan(0);
		const wash = (name: string) => {
			const probe = document.createElement("i");
			probe.style.background = name;
			of.appendChild(probe);
			const ground = drawnGround(probe);
			probe.remove();
			return ground;
		};
		for (const keyboard of off ? [false] : [false, true]) {
			// A key, for the focus to be the keyboard's.
			await userEvent.keyboard("{Home}");
			(keyboard ? entry : other).focus();
			expect(entry.matches(":focus-visible")).toBe(keyboard);
			await inEachState(entry, (state) => {
				// One wash at a time: two states at once are the pressed one.
				const [rest, hovered] = keyboard
					? ["var(--s-selected)", "var(--s-pressed)"]
					: ["none", "var(--s-hover)"];
				const drawn = { "at rest": rest, hovered, pressed: "var(--s-pressed)" }[state];
				if (!off) expect(drawnGround(entry), state).toEqual(wash(drawn));
				expect(textsIn(entry), state).toEqual(written);
				for (const text of written) {
					const what = `${text.textContent?.trim()} ${state}, keyboard ${keyboard}`;
					expect(textContrast(text), what).toBeGreaterThanOrEqual(
						off ? DISABLED_CONTRAST : TEXT_CONTRAST_AA,
					);
				}
			});
		}
	}
}
