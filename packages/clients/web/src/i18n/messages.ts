import { DISPLAY_LANGUAGES } from "@lasterm/shared";

/** Locales are ordered as in the shared inventory. English is always first. */
export type LocalizedMessage = readonly [string, string, string, string, string, string, string];

const localeIndices = new Map(DISPLAY_LANGUAGES.map(({ locale }, index) => [locale, index]));
const countFormats = new Map<string, Intl.NumberFormat>();
const pluralRules = new Map<string, Intl.PluralRules>();

export function formatCount(locale: string, value: number): string {
	let format = countFormats.get(locale);
	if (!format) {
		format = new Intl.NumberFormat(locale);
		countFormats.set(locale, format);
	}
	return format.format(value);
}

type SizeUnits = readonly [string, string, string, string, string];

const SIZE_UNITS: Readonly<Record<string, SizeUnits>> = {
	es: ["B", "kB", "MB", "GB", "TB"],
	fr: ["o", "Ko", "Mo", "Go", "To"],
};
const COMMON_SIZE_UNITS: SizeUnits = ["B", "KB", "MB", "GB", "TB"];
const sizeUnitsOf = new Map<string, SizeUnits>();

/** The units of a file size, from bytes to terabytes, in the language of `locale`. */
export function sizeUnits(locale: string): SizeUnits {
	let units = sizeUnitsOf.get(locale);
	if (!units) {
		units = SIZE_UNITS[new Intl.Locale(locale).language] ?? COMMON_SIZE_UNITS;
		sizeUnitsOf.set(locale, units);
	}
	return units;
}

export function isSingular(locale: string, value: number): boolean {
	let rules = pluralRules.get(locale);
	if (!rules) {
		rules = new Intl.PluralRules(locale);
		pluralRules.set(locale, rules);
	}
	return rules.select(value) === "one";
}

export function message(
	locale: string,
	value: LocalizedMessage,
	parameters: Readonly<Record<string, string | number>> = {},
): string {
	const template = value?.[localeIndices.get(locale) ?? 0] || value?.[0] || "Message unavailable";
	return template.replace(/\{([a-z][a-zA-Z0-9]*)\}/g, (token, key: string) =>
		Object.hasOwn(parameters, key) ? String(parameters[key]) : token,
	);
}
