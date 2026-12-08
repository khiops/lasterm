import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const locales = ["en-US", "fr", "es", "de", "pt-BR", "zh-Hans", "ja"];
const webDirectory = new URL("../packages/clients/web/src/i18n/", import.meta.url);
const inventoryFile = new URL("../packages/shared/src/display-languages.json", import.meta.url);
const contractFile = new URL("display-language-contract.json", import.meta.url);
const inventory: { locale: string; name: string; formatLocale: string }[] = JSON.parse(
	readFileSync(inventoryFile, "utf8"),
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

// Keep the checked-in keys, aliases and interpolation tokens independent of the
// translations. For an intentional change to the message interface, run
// node scripts/check-display-language-catalogues.ts --write-contract
// and review the contract diff together with the caller change.
type WebContract = Record<string, Record<string, string>>;
const writeContract = process.argv[2] === "--write-contract";
const contract: WebContract = writeContract ? {} : JSON.parse(readFileSync(contractFile, "utf8"));
const actual: WebContract = {};
const errors: string[] = [];
let messages = 0;

function placeholders(text: string): string {
	return [...new Set(text.match(/\{[a-z][a-zA-Z0-9]*\}/g) ?? [])].sort().join(",");
}

function readCatalogue(file: string, source: ts.SourceFile, expected: Record<string, string>) {
	const found = new Map<string, string>();

	function readProperties(prefix: string, object: ts.ObjectLiteralExpression): void {
		const names = new Set<string>();
		for (const property of object.properties) {
			if (
				!ts.isPropertyAssignment(property) ||
				(!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
			) {
				errors.push(`${file} ${prefix}: expected a named catalogue property`);
				continue;
			}
			const key = `${prefix}.${property.name.text}`;
			if (names.has(key) || found.has(key)) {
				errors.push(`${file} ${key}: duplicate message key`);
			}
			names.add(key);
			const value = property.initializer;
			if (ts.isObjectLiteralExpression(value)) {
				readProperties(key, value);
				continue;
			}
			if (ts.isPropertyAccessExpression(value)) {
				found.set(key, `@${value.getText(source)}`);
				continue;
			}
			if (!ts.isArrayLiteralExpression(value)) {
				errors.push(`${file} ${key}: expected a translation tuple or message alias`);
				continue;
			}
			messages++;
			const entries = value.elements.map((entry) =>
				ts.isStringLiteralLike(entry) ? entry.text : "",
			);
			if (entries.length !== locales.length) {
				errors.push(
					`${file} ${key}: expected ${locales.length} translations, got ${entries.length}`,
				);
			}
			const tokens = placeholders(entries[0] ?? "");
			found.set(key, tokens);
			// A new contract is only written for internally consistent catalogues.
			const required = expected[key] ?? tokens;
			for (const [index, entry] of entries.entries()) {
				if (!entry.trim() || placeholders(entry) !== required) {
					errors.push(
						`${file} ${key}: ${locales[index]} is blank or changes required placeholders (${required || "none"})`,
					);
				}
			}
		}
	}

	for (const statement of source.statements) {
		if (!ts.isVariableStatement(statement)) continue;
		for (const { name, initializer } of statement.declarationList.declarations) {
			let value = initializer;
			while (value && (ts.isAsExpression(value) || ts.isSatisfiesExpression(value))) {
				value = value.expression;
			}
			if (value && ts.isIdentifier(name) && ts.isObjectLiteralExpression(value)) {
				readProperties(name.text, value);
			}
		}
	}
	return Object.fromEntries(
		[...found].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
}

for (const file of readdirSync(webDirectory)
	.filter((name) => name.endsWith("-messages.ts"))
	.sort()) {
	const url = new URL(file, webDirectory);
	const source = ts.createSourceFile(
		fileURLToPath(url),
		readFileSync(url, "utf8"),
		ts.ScriptTarget.Latest,
	);
	const found = readCatalogue(file, source, contract[file] ?? {});
	if (!Object.keys(found).length) errors.push(`${file}: empty message catalogue`);
	actual[file] = found;
}

if (!writeContract) {
	for (const [file, expected] of Object.entries(contract)) {
		for (const [key, requirement] of Object.entries(expected)) {
			const found = actual[file]?.[key];
			if (found === undefined) {
				errors.push(`${file} ${key}: missing required message`);
			} else if (found !== requirement && (found.startsWith("@") || requirement.startsWith("@"))) {
				errors.push(`${file} ${key}: changed required message alias`);
			}
		}
	}
	for (const [file, found] of Object.entries(actual)) {
		for (const key of Object.keys(found)) {
			if (!Object.hasOwn(contract[file] ?? {}, key)) {
				errors.push(`${file} ${key}: message is missing from the contract`);
			}
		}
	}
}

if (errors.length || !messages) {
	throw new Error(errors.join("\n") || "No web display language messages were found");
}
if (writeContract) {
	writeFileSync(contractFile, `${JSON.stringify(actual, null, "\t")}\n`);
}
console.log(`Checked ${messages} web messages in ${locales.length} display language catalogues.`);
