import type { LocalizedMessage } from "./messages.js";

export const settingsRuntimeMessages = {
	settingSave: [
		"Setting save failed: {detail}",
		"Impossible d’enregistrer le réglage : {detail}",
		"No se pudo guardar el ajuste: {detail}",
		"Einstellung konnte nicht gespeichert werden: {detail}",
		"Não foi possível salvar a configuração: {detail}",
		"无法保存设置：{detail}",
		"設定を保存できませんでした：{detail}",
	],
	settingSaveUnknown: [
		"Setting save failed: Failed to save setting",
		"Impossible d’enregistrer le réglage.",
		"No se pudo guardar el ajuste.",
		"Einstellung konnte nicht gespeichert werden.",
		"Não foi possível salvar a configuração.",
		"无法保存设置。",
		"設定を保存できませんでした。",
	],
	profileSave: [
		"Could not save the profile: {detail}",
		"Impossible d’enregistrer le profil : {detail}",
		"No se pudo guardar el perfil: {detail}",
		"Profil konnte nicht gespeichert werden: {detail}",
		"Não foi possível salvar o perfil: {detail}",
		"无法保存配置文件：{detail}",
		"プロファイルを保存できませんでした：{detail}",
	],
	themeSave: [
		"Could not save the theme: {detail}",
		"Impossible d’enregistrer le thème : {detail}",
		"No se pudo guardar el tema: {detail}",
		"Design konnte nicht gespeichert werden: {detail}",
		"Não foi possível salvar o tema: {detail}",
		"无法保存主题：{detail}",
		"テーマを保存できませんでした：{detail}",
	],
	themeImport: [
		"Could not import the theme: {detail}",
		"Impossible d’importer le thème : {detail}",
		"No se pudo importar el tema: {detail}",
		"Design konnte nicht importiert werden: {detail}",
		"Não foi possível importar o tema: {detail}",
		"无法导入主题：{detail}",
		"テーマをインポートできませんでした：{detail}",
	],
} as const satisfies Record<string, LocalizedMessage>;
