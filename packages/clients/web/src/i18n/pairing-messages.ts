import { type LocalizedMessage, message } from "./messages.js";

export const pairingMessages = {
	title: [
		"Authentication Required",
		"Authentification requise",
		"Se requiere autenticación",
		"Authentifizierung erforderlich",
		"Autenticação necessária",
		"需要身份验证",
		"認証が必要です",
	],
	/** Its names are those of the settings page and its button. */
	instructions: [
		"On the computer where Lasterm runs, open {settings}, {devices}, then “{pair}”. Enter the code shown there.",
		"Sur l’ordinateur où tourne Lasterm, ouvrez {settings}, {devices}, puis « {pair} ». Saisissez ici le code affiché.",
		"En el equipo donde se ejecuta Lasterm, abre {settings}, {devices} y luego «{pair}». Introduce aquí el código que se muestra.",
		"Öffnen Sie auf dem Computer, auf dem Lasterm läuft, {settings}, {devices}, dann „{pair}“. Geben Sie hier den angezeigten Code ein.",
		"No computador em que o Lasterm é executado, abra {settings}, {devices} e depois “{pair}”. Digite aqui o código exibido.",
		"在运行 Lasterm 的计算机上，打开“{settings}”、“{devices}”，然后选择“{pair}”。在此输入显示的配对码。",
		"Lasterm を実行しているコンピューターで「{settings}」、「{devices}」、「{pair}」の順に開き、表示されたコードをここに入力してください。",
	],
	withoutScreen: [
		"If it has no screen, run the command “pair” of the program that runs there, for example:",
		"S’il n’a pas d’écran, lancez-y la commande « pair » du programme qui tourne, par exemple :",
		"Si no tiene pantalla, ejecuta allí el comando «pair» del programa en marcha, por ejemplo:",
		"Hat er keinen Bildschirm, führen Sie dort den Befehl „pair“ des laufenden Programms aus, zum Beispiel:",
		"Se ele não tiver tela, execute nele o comando “pair” do programa em execução, por exemplo:",
		"如果该计算机没有屏幕，请在其上运行当前程序的“pair”命令，例如：",
		"画面がない場合は、そこで動作しているプログラムの「pair」コマンドを実行してください。例：",
	],
	code: [
		"Pairing code",
		"Code de jumelage",
		"Código de vinculación",
		"Kopplungscode",
		"Código de pareamento",
		"配对码",
		"ペアリングコード",
	],
	trustDays: [
		"Trust this device for {days} days",
		"Faire confiance à cet appareil pendant {days} jours",
		"Confiar en este dispositivo durante {days} días",
		"Diesem Gerät {days} Tage lang vertrauen",
		"Confiar neste dispositivo por {days} dias",
		"信任此设备 {days} 天",
		"このデバイスを {days} 日間信頼する",
	],
	trustOneDay: [
		"Trust this device for 1 day",
		"Faire confiance à cet appareil pendant 1 jour",
		"Confiar en este dispositivo durante 1 día",
		"Diesem Gerät 1 Tag lang vertrauen",
		"Confiar neste dispositivo por 1 dia",
		"信任此设备 1 天",
		"このデバイスを 1 日間信頼する",
	],
	trustUntilRemoved: [
		"Trust this device until it is removed",
		"Faire confiance à cet appareil jusqu’à son retrait",
		"Confiar en este dispositivo hasta que se quite",
		"Diesem Gerät vertrauen, bis es entfernt wird",
		"Confiar neste dispositivo até que ele seja removido",
		"信任此设备，直到将其移除",
		"削除されるまでこのデバイスを信頼する",
	],
	trustAdvice: [
		"It will reconnect without a code, even after Lasterm restarts. Tick this only on a device of your own, and not if other people have an account on the computer where Lasterm runs.",
		"Il se reconnectera sans code, même après un redémarrage de Lasterm. Ne cochez que sur un appareil à vous, et pas si d’autres personnes ont un compte sur l’ordinateur où tourne Lasterm.",
		"Volverá a conectarse sin código, incluso después de reiniciar Lasterm. Marca esta casilla solo en un dispositivo tuyo, y no lo hagas si otras personas tienen una cuenta en el equipo donde se ejecuta Lasterm.",
		"Es verbindet sich ohne Code wieder, auch nach einem Neustart von Lasterm. Nur auf einem eigenen Gerät ankreuzen, und nicht, wenn andere Personen ein Konto auf dem Computer haben, auf dem Lasterm läuft.",
		"Ele se reconectará sem código, mesmo depois que o Lasterm for reiniciado. Marque apenas em um dispositivo seu, e não se outras pessoas tiverem uma conta no computador em que o Lasterm é executado.",
		"即使 Lasterm 重新启动，此设备也无需配对码即可重新连接。请仅在您自己的设备上勾选；如果其他人在运行 Lasterm 的计算机上拥有帐户，请勿勾选。",
		"Lasterm の再起動後も、コードなしで再接続します。自分のデバイスでのみチェックしてください。Lasterm を実行しているコンピューターに他の人のアカウントがある場合は、チェックしないでください。",
	],
	trustRenewed: [
		"This time starts again at each use.",
		"Cette durée repart à chaque utilisation.",
		"Este plazo vuelve a empezar con cada uso.",
		"Diese Zeit beginnt mit jeder Nutzung neu.",
		"Esse prazo recomeça a cada uso.",
		"每次使用后，此期限都会重新计算。",
		"この期間は、使用するたびに最初から数え直されます。",
	],
	verifying: [
		"Verifying…",
		"Vérification…",
		"Verificando…",
		"Wird überprüft…",
		"Verificando…",
		"正在验证…",
		"確認しています…",
	],
	connect: ["Connect", "Se connecter", "Conectar", "Verbinden", "Conectar", "连接", "接続"],
	authenticated: [
		"Authenticated! Connecting…",
		"Authentification réussie. Connexion…",
		"Autenticación correcta. Conectando…",
		"Authentifizierung erfolgreich. Verbindung wird hergestellt…",
		"Autenticação concluída. Conectando…",
		"身份验证成功，正在连接…",
		"認証されました。接続しています…",
	],
	generate: [
		"Generate Pairing Code",
		"Générer un code de jumelage",
		"Generar código de vinculación",
		"Kopplungscode erzeugen",
		"Gerar código de pareamento",
		"生成配对码",
		"ペアリングコードを生成",
	],
	generating: [
		"Generating…",
		"Génération…",
		"Generando…",
		"Wird erzeugt…",
		"Gerando…",
		"正在生成…",
		"生成しています…",
	],
	copyCode: [
		"Copy code",
		"Copier le code",
		"Copiar código",
		"Code kopieren",
		"Copiar código",
		"复制配对码",
		"コードをコピー",
	],
	copiedCode: [
		"Copied",
		"Code copié",
		"Código copiado",
		"Code kopiert",
		"Código copiado",
		"已复制配对码",
		"コードをコピーしました",
	],
	copy: ["Copy", "Copier", "Copiar", "Kopieren", "Copiar", "复制", "コピー"],
	copied: ["Copied!", "Copié !", "¡Copiado!", "Kopiert!", "Copiado!", "已复制", "コピーしました"],
	expires: [
		"Expires in {count}s",
		"Expire dans {count} s",
		"Caduca en {count} s",
		"Läuft in {count} Sek. ab",
		"Expira em {count} s",
		"{count} 秒后过期",
		"有効期限まで {count} 秒",
	],
	tooManyCodes: [
		"Too many active pairing codes",
		"Trop de codes de jumelage sont actifs",
		"Hay demasiados códigos de vinculación activos",
		"Zu viele aktive Kopplungscodes",
		"Há muitos códigos de pareamento ativos",
		"有效配对码过多",
		"有効なペアリングコードが多すぎます",
	],
	tooManyAttempts: [
		"Too many verification attempts",
		"Trop de tentatives de vérification",
		"Demasiados intentos de verificación",
		"Zu viele Prüfversuche",
		"Muitas tentativas de verificação",
		"验证次数过多",
		"確認の試行回数が多すぎます",
	],
	badFormat: [
		"Code must be 8 digits",
		"Le code doit comporter 8 chiffres",
		"El código debe tener 8 dígitos",
		"Der Code muss achtstellig sein",
		"O código deve ter 8 dígitos",
		"配对码必须为 8 位数字",
		"コードは 8 桁の数字で入力してください",
	],
	notFound: [
		"Unknown pairing code",
		"Code de jumelage inconnu",
		"Código de vinculación desconocido",
		"Unbekannter Kopplungscode",
		"Código de pareamento desconhecido",
		"配对码无效",
		"ペアリングコードが見つかりません",
	],
	alreadyUsed: [
		"Code already redeemed",
		"Code déjà utilisé",
		"El código ya se utilizó",
		"Der Code wurde bereits eingelöst",
		"O código já foi usado",
		"配对码已使用",
		"このコードは使用済みです",
	],
	expired: [
		"Code has expired",
		"Le code a expiré",
		"El código caducó",
		"Der Code ist abgelaufen",
		"O código expirou",
		"配对码已过期",
		"コードの有効期限が切れています",
	],
	verifyFailed: [
		"Could not verify the pairing code",
		"Impossible de vérifier le code de jumelage",
		"No se pudo verificar el código de vinculación",
		"Der Kopplungscode konnte nicht geprüft werden",
		"Não foi possível verificar o código de pareamento",
		"无法验证配对码",
		"ペアリングコードを確認できませんでした",
	],
	generateFailed: [
		"Could not generate a pairing code",
		"Impossible de générer un code de jumelage",
		"No se pudo generar un código de vinculación",
		"Ein Kopplungscode konnte nicht erzeugt werden",
		"Não foi possível gerar um código de pareamento",
		"无法生成配对码",
		"ペアリングコードを生成できませんでした",
	],
	serverError: [
		"Server error ({status})",
		"Erreur du serveur ({status})",
		"Error del servidor ({status})",
		"Serverfehler ({status})",
		"Erro do servidor ({status})",
		"服务器错误（{status}）",
		"サーバーエラー（{status}）",
	],
	withStatus: [
		"{summary} (HTTP {status})",
		"{summary} (HTTP {status})",
		"{summary} (HTTP {status})",
		"{summary} (HTTP {status})",
		"{summary} (HTTP {status})",
		"{summary}（HTTP {status}）",
		"{summary}（HTTP {status}）",
	],
	withDetail: [
		"{summary}: {detail}",
		"{summary} : {detail}",
		"{summary}: {detail}",
		"{summary}: {detail}",
		"{summary}: {detail}",
		"{summary}：{detail}",
		"{summary}: {detail}",
	],
	withCode: [
		"{summary} ({code})",
		"{summary} ({code})",
		"{summary} ({code})",
		"{summary} ({code})",
		"{summary} ({code})",
		"{summary}（{code}）",
		"{summary}（{code}）",
	],
} satisfies Record<string, LocalizedMessage>;

type PairOperation = "generate" | "verify";
export type PairingFailure =
	| { kind: "html"; status: number }
	| { kind: "http"; status: number; code?: string; detail?: string }
	| { kind: "exception"; detail: string };

export async function readPairingFailure(response: Response): Promise<PairingFailure> {
	const body = await response.text().catch(() => "");
	if (body.trimStart().startsWith("<")) return { kind: "html", status: response.status };

	let decoded:
		| { code?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } }
		| undefined;
	try {
		decoded = JSON.parse(body);
	} catch {
		// Unstructured HTTP failure. Only the status is needed for display.
	}
	const code = decoded?.error?.code ?? decoded?.code;
	const detail = decoded?.error?.message ?? decoded?.message;
	return {
		kind: "http",
		status: response.status,
		...(typeof code === "string" && { code }),
		...(typeof detail === "string" && { detail }),
	};
}

function recognizedFailure(
	code: string | undefined,
	operation: PairOperation,
): LocalizedMessage | undefined {
	switch (code) {
		case "RATE_LIMIT":
			return operation === "generate"
				? pairingMessages.tooManyCodes
				: pairingMessages.tooManyAttempts;
		case "INVALID_FORMAT":
			return pairingMessages.badFormat;
		case "CODE_NOT_FOUND":
			return pairingMessages.notFound;
		case "CODE_USED":
			return pairingMessages.alreadyUsed;
		case "CODE_EXPIRED":
			return pairingMessages.expired;
		default:
			return undefined;
	}
}

export function pairingFailureText(
	locale: string,
	operation: PairOperation,
	failure: PairingFailure,
): string {
	const copy = pairingMessages;
	if (failure.kind === "html") return message(locale, copy.serverError, { status: failure.status });
	const generic = operation === "verify" ? copy.verifyFailed : copy.generateFailed;
	if (failure.kind === "exception") {
		return message(locale, copy.withDetail, {
			summary: message(locale, generic),
			detail: failure.detail,
		});
	}
	const recognized = recognizedFailure(failure.code, operation);
	const summary = message(locale, recognized ?? generic);
	const described = failure.code
		? message(locale, copy.withCode, { summary, code: failure.code })
		: summary;
	if (failure.detail && failure.detail !== recognized?.[0]) {
		return message(locale, copy.withDetail, { summary: described, detail: failure.detail });
	}
	if (failure.code) return described;
	return message(locale, copy.withStatus, { summary, status: failure.status });
}
