import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const script = "scripts/check-display-language-catalogues.ts";
const inventory = "packages/shared/src/display-languages.json";
const catalogue = "packages/clients/web/src/i18n";
const repo = fileURLToPath(new URL("../", import.meta.url));

const messages = {
	killTerminal: [
		'Kill "{name}"',
		"Arrêter « {name} »",
		"Cerrar «{name}»",
		"„{name}“ beenden",
		"Encerrar “{name}”",
		"终止“{name}”",
		"「{name}」を終了",
	],
	"settings.open": [
		"Settings",
		"Paramètres",
		"Ajustes",
		"Einstellungen",
		"Configurações",
		"设置",
		"設定",
	],
	oneUpload: [
		"One upload",
		"Un envoi",
		"Una subida",
		"Ein Upload",
		"Um envio",
		"一项上传",
		"アップロード1件",
	],
	otherUploads: [
		"{count} uploads",
		"{count} envois",
		"{count} subidas",
		"{count} Uploads",
		"{count} envios",
		"{count} 项上传",
		"{count}件のアップロード",
	],
};

function runValidator(variants: Record<string, string[]>) {
	const target = join(repo, "target");
	mkdirSync(target, { recursive: true });
	const scratch = mkdtempSync(join(target, "catalogue-check-"));
	try {
		for (const file of [script, inventory]) {
			const destination = join(scratch, file);
			mkdirSync(dirname(destination), { recursive: true });
			copyFileSync(join(repo, file), destination);
		}
		writeFileSync(
			join(scratch, "scripts/display-language-contract.json"),
			JSON.stringify({
				"fixture-messages.ts": {
					"fixture.killTerminal": "{name}",
					"fixture.settings.open": "",
					"fixture.oneUpload": "",
					"fixture.otherUploads": "{count}",
				},
			}),
		);
		mkdirSync(join(scratch, catalogue), { recursive: true });
		writeFileSync(
			join(scratch, catalogue, "fixture-messages.ts"),
			`export const fixture = ${JSON.stringify(variants)};`,
		);
		const result = spawnSync(process.execPath, [join(scratch, script)], { encoding: "utf8" });
		if (result.error) throw result.error;
		return result;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

test("the catalogue check accepts four complete messages in seven languages", () => {
	const result = runValidator(messages);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /Checked 4 web messages in 7 display language catalogues/);
});

test.each([
	{
		damaged: {
			...messages,
			killTerminal: messages.killTerminal.map((text) => text.replace("{name}", "")),
		},
		error: /fixture\.killTerminal: en-US is blank or changes required placeholders \(\{name\}\)/,
	},
	{
		damaged: {
			killTerminal: messages.killTerminal,
			oneUpload: messages.oneUpload,
			otherUploads: messages.otherUploads,
		},
		error: /fixture\.settings\.open: missing required message/,
	},
	{
		damaged: {
			killTerminal: messages.killTerminal,
			"settings.open": messages["settings.open"],
			oneUpload: messages.oneUpload,
		},
		error: /fixture\.otherUploads: missing required message/,
	},
	{
		damaged: { ...messages, oneUpload: messages.oneUpload.slice(0, -1) },
		error: /fixture\.oneUpload: expected 7 translations, got 6/,
	},
	{
		damaged: { ...messages, otherUploads: [" ", ...messages.otherUploads.slice(1)] },
		error: /fixture\.otherUploads: en-US is blank or changes required placeholders \(\{count\}\)/,
	},
])("the catalogue check rejects $error", ({ damaged, error }) => {
	const result = runValidator(damaged);
	assert.equal(result.status, 1, result.stdout || result.stderr);
	assert.match(result.stderr, error);
});
