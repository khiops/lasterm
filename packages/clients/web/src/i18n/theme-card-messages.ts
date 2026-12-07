import type { LocalizedMessage } from "./messages.js";

export const themeCardMessages = {
	edit: [
		"Edit theme",
		"Modifier le thème",
		"Editar tema",
		"Design bearbeiten",
		"Editar tema",
		"编辑主题",
		"テーマを編集",
	],
	editNamed: [
		"Edit {name}",
		"Modifier {name}",
		"Editar {name}",
		"{name} bearbeiten",
		"Editar {name}",
		"编辑 {name}",
		"{name} を編集",
	],
} satisfies Record<string, LocalizedMessage>;
