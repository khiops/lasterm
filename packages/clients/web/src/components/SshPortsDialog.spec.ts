import type { SshPortView } from "@lasterm/shared";
import { createPinia } from "pinia";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp, h, nextTick } from "vue";
import { useDisplayLanguageStore } from "../stores/display-language.js";
import { hubFetch } from "../utils/hub-fetch.js";
import SshPortsDialog from "./SshPortsDialog.vue";

vi.mock("../utils/hub-fetch.js", () => ({ hubFetch: vi.fn() }));

it("manages and copies the selected host's rules", async () => {
	const root = document.createElement("div");
	document.body.append(root);
	const writes: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
	let saved: SshPortView | undefined;
	let portClaimed = false;
	let heldWrite: Promise<void> | undefined;
	let heldList: { reached: () => void; wait: Promise<void> } | undefined;
	vi.mocked(hubFetch).mockImplementation(async (url, init) => {
		const path = new URL(String(url), "http://localhost").pathname;
		const method = init?.method ?? "GET";
		if (method === "GET") {
			if (heldList) {
				heldList.reached();
				await heldList.wait;
			}
			return Response.json(saved ? [saved] : []);
		}
		const body =
			init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
		writes.push({ method, path, body });
		await heldWrite;
		if (portClaimed) {
			return Response.json(
				{ error: { code: "SSH_PORT_CLAIMED", message: "Local port 9000 is already claimed." } },
				{ status: 409 },
			);
		}
		if (method === "DELETE") {
			saved = undefined;
			return new Response(null, { status: 204 });
		}
		const input = { ...saved, ...body } as SshPortView;
		const movingListener = input.enabled && saved?.local_port !== input.local_port;
		saved = { ...input, id: "rule", status: input.enabled ? "listening" : "disabled" };
		const response: SshPortView = movingListener ? { ...saved, status: "starting" } : saved;
		return Response.json(response, { status: method === "POST" ? 201 : 200 });
	});
	const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	const app = createApp({
		render: () =>
			h(SshPortsDialog, {
				hostId: "chosen",
				hostLabel: "Chosen",
				connectionAction: "Reconnect",
				unusableJump: false,
			}),
	});
	const pinia = createPinia();
	app.use(pinia).mount(root);
	onTestFinished(() => {
		app.unmount();
		root.remove();
		clipboard.mockRestore();
		vi.mocked(hubFetch).mockReset();
	});

	async function click(label: string): Promise<void> {
		const button = [...document.querySelectorAll<HTMLButtonElement>(".ports-dialog button")].find(
			(element) => (element.getAttribute("aria-label") ?? element.textContent?.trim()) === label,
		);
		if (!button || button.disabled) throw new Error(`Unavailable action ${label}`);
		// A drawing alone says its name when hovered.
		if (button.textContent?.trim() === "") {
			expect(button.title).toBe(label);
			expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
		}
		button.click();
		await nextTick();
	}
	const buttonRow = () =>
		[...document.querySelectorAll(".dialog-frame__buttons .app-button")].map((button) => [
			button.textContent?.trim(),
			/app-button--(main|ordinary|quiet|danger)/.exec(button.className)?.[1],
		]);
	const inputField = (label: string) => {
		const field = [...document.querySelectorAll<HTMLLabelElement>(".ports-fields label")]
			.find((element) => element.textContent?.trim() === label)
			?.querySelector("input");
		if (!field) throw new Error(`Missing field ${label}`);
		return field;
	};
	const change = (field: HTMLInputElement, value: string) => {
		field.value = value;
		field.dispatchEvent(new Event("input", { bubbles: true }));
	};
	async function beforeListReturns(
		action: () => void | Promise<void>,
		verify: () => void | Promise<void>,
	) {
		let notifyRead!: () => void;
		let releaseRead!: () => void;
		const started = new Promise<void>((resolve) => {
			notifyRead = resolve;
		});
		const finished = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		heldList = { reached: notifyRead, wait: finished };
		try {
			await action();
			await started;
			await nextTick();
			await verify();
		} finally {
			heldList = undefined;
			releaseRead();
		}
	}
	await vi.waitFor(() => expect(document.body.textContent).toContain("No saved SSH ports"));
	expect(buttonRow()).toEqual([
		["Close", "ordinary"],
		["Add port", "ordinary"],
	]);
	await click("Add port");
	expect(buttonRow()).toEqual([
		["Cancel", "ordinary"],
		["Save port", "main"],
	]);
	expect(inputField("Remote address").value).toBe("127.0.0.1");
	expect(document.activeElement).toBe(inputField("Remote address"));
	change(inputField("Remote port"), "5522");
	await nextTick();
	expect(inputField("Local port").value).toBe("5522");
	change(inputField("Local port"), "9000");
	change(inputField("Remote port"), "7070");
	await nextTick();
	expect(inputField("Local port").value).toBe("9000");
	document
		.querySelector("form")
		?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	await vi.waitFor(() => expect(document.querySelector("[data-status='disabled']")).not.toBeNull());
	expect(writes[0]).toEqual({
		method: "POST",
		path: "/api/hosts/chosen/ssh-ports",
		body: { local_port: 9000, remote_host: "127.0.0.1", remote_port: 7070, enabled: false },
	});
	const enablePort = document.querySelector<HTMLInputElement>(
		'input[type="checkbox"][aria-label="Enable local port 9000"]',
	);
	expect(enablePort?.title).toBe("Enable local port 9000");
	const row = enablePort?.closest("li");
	expect(row?.textContent).not.toContain("Enabled");
	expect(row?.querySelector("[data-status]")?.textContent).toBe("Disabled");
	enablePort?.click();
	await vi.waitFor(() =>
		expect(document.querySelector("[data-status='listening']")).not.toBeNull(),
	);
	await click("Copy local address");
	expect(clipboard).toHaveBeenCalledWith("127.0.0.1:9000");
	await click("Edit");
	change(inputField("Remote address"), "service.example");
	change(inputField("Local port"), "9001");
	await beforeListReturns(
		() => click("Save port"),
		() => {
			expect(row?.querySelector(".ports-endpoints code")?.textContent).toBe("127.0.0.1:9001");
			expect(row?.querySelector(".ports-endpoints code:last-child")?.textContent).toBe(
				"service.example:7070",
			);
			expect(row?.querySelector("[data-status]")?.textContent).toBe("Starting…");
			expect(
				row?.querySelector<HTMLButtonElement>('button[aria-label="Copy local address"]')?.disabled,
			).toBe(true);
		},
	);
	await vi.waitFor(() =>
		expect(row?.querySelector("[data-status]")?.textContent).toBe("Listening"),
	);
	expect(clipboard.mock.calls).toEqual([["127.0.0.1:9000"]]);
	await click("Copy local address");
	expect(clipboard.mock.calls).toEqual([["127.0.0.1:9000"], ["127.0.0.1:9001"]]);
	expect(writes[2]).toEqual({
		method: "PATCH",
		path: "/api/hosts/chosen/ssh-ports/rule",
		body: { local_port: 9001, remote_host: "service.example", remote_port: 7070 },
	});
	await beforeListReturns(
		() => enablePort?.click(),
		() => {
			expect(
				row?.querySelector<HTMLButtonElement>('button[aria-label="Copy local address"]')?.disabled,
			).toBe(true);
			expect(row?.querySelector("[data-status]")?.textContent).toBe("Disabled");
		},
	);
	enablePort?.click();
	await vi.waitFor(() =>
		expect(row?.querySelector("[data-status]")?.textContent).toBe("Listening"),
	);
	await click("Edit");
	await beforeListReturns(
		() => click("Remove"),
		() => expect(document.querySelector('button[aria-label="Copy local address"]')).toBeNull(),
	);
	await vi.waitFor(() => expect(document.body.textContent).toContain("No saved SSH ports"));
	expect(document.querySelector(".ports-form")).toBeNull();
	expect(writes[5]).toMatchObject({ method: "DELETE", path: "/api/hosts/chosen/ssh-ports/rule" });

	// The keyboard on Cancel goes on to the next port, not back to the top.
	await click("Add port");
	document.querySelector<HTMLElement>(".dialog-frame__buttons .app-button")?.focus();
	await click("Cancel");
	expect(document.activeElement?.textContent?.trim()).toBe("Add port");

	await click("Add port");
	change(inputField("Remote port"), "8000");
	await nextTick();
	await click("Save port");
	await vi.waitFor(() => expect(document.querySelector(".ports-rule")).not.toBeNull());
	expect(document.activeElement?.textContent?.trim()).toBe("Add port");
	// None of a rule's buttons is a main one. It listens from here on.
	expect(document.querySelectorAll(".ports-rule .app-button")).toHaveLength(4);
	expect(document.querySelector(".ports-rule .app-button--main")).toBeNull();
	document.querySelector<HTMLInputElement>(".ports-rule input")?.click();
	const copyAddress = () =>
		document.querySelector<HTMLButtonElement>('button[aria-label="Copy local address"]');
	await vi.waitFor(() => expect(copyAddress()?.disabled).toBe(false));

	portClaimed = true;
	await click("Add port");
	change(inputField("Remote address"), "db.example");
	change(inputField("Remote port"), "9000");
	await nextTick();
	let answer = () => {};
	heldWrite = new Promise((resolve) => {
		answer = resolve;
	});
	await click("Save port");
	// One request at a time: what would send another waits for the hub.
	const save = document.querySelector<HTMLButtonElement>('.ports-dialog [type="submit"]');
	try {
		expect(save?.disabled).toBe(true);
		const ofTheRule = document.querySelectorAll(".ports-rule input, .ports-rule button");
		expect(ofTheRule).toHaveLength(5);
		expect([...ofTheRule].filter((control) => !control.matches(":disabled"))).toEqual([]);
	} finally {
		answer();
	}
	const warning = () =>
		document.querySelector(".dialog-frame__buttons .ports-warning")?.textContent?.trim();
	await vi.waitFor(() => expect(warning()).toBe("Local port 9000 is already claimed."));
	await useDisplayLanguageStore(pinia).choose("fr");
	await nextTick();
	expect(warning()).toBe(
		"Ce port local est déjà réservé par une redirection SSH. Détails : Local port 9000 is already claimed.",
	);
	expect(writes).toHaveLength(9);

	// What was typed is still there, to correct and send again.
	expect(
		[...document.querySelectorAll<HTMLInputElement>(".ports-fields input")].map((f) => f.value),
	).toEqual(["db.example", "9000", "9000"]);
	portClaimed = false;
	change(
		document.querySelectorAll<HTMLInputElement>(".ports-fields input")[2] as HTMLInputElement,
		"9001",
	);
	await nextTick();
	expect(save?.disabled).toBe(false);
	save?.click();
	await vi.waitFor(() => expect(document.querySelector(".ports-fields")).toBeNull());
	expect(writes).toHaveLength(10);
	expect(writes[9]?.body).toMatchObject({
		remote_host: "db.example",
		remote_port: 9000,
		local_port: 9001,
	});
	expect(warning()).toBeUndefined();
});
