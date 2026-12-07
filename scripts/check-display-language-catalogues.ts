import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const locales = ["en-US", "fr", "es", "de", "pt-BR", "zh-Hans", "ja"];
const webDirectory = new URL("../packages/clients/web/src/i18n/", import.meta.url);
const nativeInventory = new URL("../packages/shared/src/display-languages.json", import.meta.url);
const inventory: { locale: string; name: string; formatLocale: string }[] = JSON.parse(
	readFileSync(nativeInventory, "utf8"),
);

if (inventory.map(({ locale }) => locale).join(",") !== locales.join(",")) {
	throw new Error(
		"The shared display language inventory must declare the seven catalogues in order",
	);
}
for (const { locale, name, formatLocale } of inventory) {
	if (!name.trim() || !Intl.NumberFormat.supportedLocalesOf(formatLocale).length) {
		throw new Error(`Missing language name or formatting locale for ${locale}`);
	}
}

function placeholders(text: string): string {
	return [...new Set(text.match(/\{[a-z][a-zA-Z0-9]*\}/g) ?? [])].sort().join(",");
}

const errors: string[] = [];
let messages = 0;
for (const name of readdirSync(webDirectory).filter((file) => file.endsWith("-messages.ts"))) {
	const file = new URL(name, webDirectory);
	const parsed = ts.createSourceFile(
		fileURLToPath(file),
		readFileSync(file, "utf8"),
		ts.ScriptTarget.Latest,
		true,
	);
	let fileMessages = 0;
	function visit(node: ts.Node): void {
		if (ts.isPropertyAssignment(node) && ts.isArrayLiteralExpression(node.initializer)) {
			const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
			const location = `${basename(parsed.fileName)}:${line} ${node.name.getText(parsed)}`;
			const entries = node.initializer.elements.map((entry) =>
				ts.isStringLiteralLike(entry) ? entry.text : "",
			);
			fileMessages++;
			if (entries.length !== locales.length) {
				errors.push(`${location}: expected ${locales.length} translations, got ${entries.length}`);
				return;
			}
			const required = placeholders(entries[0] ?? "");
			for (const [index, entry] of entries.entries()) {
				if (!entry.trim() || placeholders(entry) !== required) {
					errors.push(`${location}: ${locales[index]} is blank or changes the placeholders`);
				}
			}
			return;
		}
		ts.forEachChild(node, visit);
	}
	visit(parsed);
	if (!fileMessages) errors.push(`${name}: empty message catalogue`);
	messages += fileMessages;
}

if (errors.length || !messages) {
	throw new Error(errors.join("\n") || "No web display language messages were found");
}
console.log(`Checked ${messages} web messages in ${locales.length} display language catalogues.`);
