import { describe, expect, it } from "vitest";
import { judgeAccess, judgeAccessAddress } from "./access-settings.js";
import { judgeAccessUpdate } from "./api/access.js";

const ADDRESS = "https://desk.example.com";

describe("the address of the remote access (#96)", () => {
	it.each([
		["HTTPS://Desk.Example.com:443/", "https://desk.example.com"],
		["https://desk.example.com:8443", "https://desk.example.com:8443"],
		["https://desk.tail1234.ts.net/", "https://desk.tail1234.ts.net"],
		// The same origin, whichever way it is written.
		["https://desk.example.com/?", ADDRESS],
		["https://desk.example.com/#", ADDRESS],
	])("keeps %s as a browser writes its origin", (given, kept) => {
		expect(judgeAccessAddress(given)).toEqual({ ok: true, value: kept });
	});
});

describe("a change of the remote access (#96)", () => {
	const PORT = "The port must be a whole number from 1 to 65535";

	it.each([
		["http", { address: "http://desk.example.com" }, "The address must start with https://"],
		[
			"an IPv4 address",
			{ address: "https://192.168.1.2" },
			"The address must have a name, not an IP address",
		],
		[
			"an IPv6 address",
			{ address: "https://[fd7a::1]" },
			"The address must have a name, not an IP address",
		],
		["a path", { address: `${ADDRESS}/lasterm` }, "The address must not have a path"],
		["a user", { address: "https://ada@desk.example.com" }, "The address must not have a user"],
		["a query", { address: `${ADDRESS}/?a=1` }, "The address must not have a query"],
		["a fragment", { address: `${ADDRESS}/#a` }, "The address must not have a fragment"],
		["port 0 in the address", { address: `${ADDRESS}:0` }, "No browser opens port 0"],
		["words", { address: "my desk" }, "The address is not a web address"],
	])("refuses %s, naming the address", (_what, given, message) => {
		expect(judgeAccessUpdate({ enabled: true, port: 4300, ...given })).toEqual({
			ok: false,
			field: "address",
			message,
		});
	});

	it.each([0, 65_536, 43.5, "4300", undefined])("refuses the port %s", (port) => {
		expect(judgeAccessUpdate({ enabled: true, address: ADDRESS, port })).toEqual({
			ok: false,
			field: "port",
			message: PORT,
		});
	});

	it.each([1, 65_535])("takes the port %s", (port) => {
		expect(judgeAccessUpdate({ enabled: true, address: ADDRESS, port })).toEqual({
			ok: true,
			update: { enabled: true, address: ADDRESS, port },
		});
	});

	it.each([undefined, null, "true", 1])("refuses %s for enabled", (enabled) => {
		expect(judgeAccessUpdate({ enabled, address: ADDRESS, port: 4300 })).toEqual({
			ok: false,
			field: "enabled",
			message: "enabled must be true or false",
		});
	});

	it("turns off without looking at the address nor the port, and writes neither", () => {
		expect(judgeAccessUpdate({ enabled: false, address: "http://x", port: 0 })).toEqual({
			ok: true,
			update: { enabled: false },
		});
	});
});

describe("the [access] section of config.toml (#96)", () => {
	it("is off when absent, with the default port and no address", () => {
		expect(judgeAccess(undefined)).toEqual({
			shown: { enabled: false, address: null, port: 4300 },
			decision: { kind: "off" },
		});
	});

	it("is off with enabled = false, whatever the two others hold, which are shown as text", () => {
		expect(judgeAccess({ enabled: false, address: ["a"], port: 0 })).toEqual({
			shown: { enabled: false, address: '["a"]', port: "0" },
			decision: { kind: "off" },
		});
	});

	it("opens at the default port when it gives none", () => {
		expect(judgeAccess({ enabled: true, address: ADDRESS }).decision).toEqual({
			kind: "open",
			address: ADDRESS,
			port: 4300,
		});
	});

	it.each([
		["enabled", { enabled: "false", address: ADDRESS }, { enabled: "false" }],
		["address", { enabled: true }, { address: null }],
		["address", { enabled: true, address: 12n }, { address: "12" }],
		[
			"port",
			{ enabled: true, address: ADDRESS, port: 9007199254740993n },
			{ port: "9007199254740993" },
		],
	])("names %s when it is wrong, and shows it as text", (field, section, shown) => {
		const judged = judgeAccess(section);
		expect(judged.decision).toMatchObject({ kind: "refused", field });
		expect(judged.shown).toMatchObject(shown);
	});

	it.each([false, "on", 3, ["a"], null])("names itself when it is %s and no table", (section) => {
		expect(judgeAccess(section).decision).toMatchObject({ kind: "refused", field: "access" });
	});
});
