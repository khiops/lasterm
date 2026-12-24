import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useDownloadsStore } from "./downloads.js";

const RUNNING = {
	id: "d1",
	status: "running",
	items: [
		{ item: 0, state: "saved" },
		{ item: 1, state: "under_way" },
	],
};
const ENDED = { id: "d1", status: "ended", items: [{ item: 1, state: "saved" }] };
const SHOWN = [
	{
		id: "d1",
		status: "ended",
		items: [
			{ item: 0, state: "saved" },
			{ item: 1, state: "saved" },
		],
	},
];

describe("useDownloadsStore", () => {
	beforeEach(() => {
		setActivePinia(createPinia());
	});

	describe("never goes back", () => {
		it("when a change comes after the state", () => {
			const store = useDownloadsStore();
			store.applyWhole({ rev: 4, downloads: [RUNNING] });
			store.applyChange({ rev: 5, downloads: [ENDED], removed: [] });
			expect(store.downloads).toEqual(SHOWN);
		});

		it("when a change comes before the state that lacks it", () => {
			const store = useDownloadsStore();
			store.applyChange({ rev: 5, downloads: [ENDED], removed: [] });
			store.applyWhole({ rev: 4, downloads: [RUNNING] });
			expect(store.downloads).toEqual(SHOWN);
		});

		it("when a change comes before the state that holds it", () => {
			const store = useDownloadsStore();
			store.applyChange({ rev: 4, downloads: [RUNNING], removed: [] });
			store.applyWhole({ rev: 5, downloads: SHOWN });
			expect(store.downloads).toEqual(SHOWN);
		});

		it("when an older state or change comes last", () => {
			const store = useDownloadsStore();
			store.applyWhole({ rev: 5, downloads: SHOWN });
			store.applyWhole({ rev: 4, downloads: [RUNNING] });
			store.applyChange({ rev: 4, downloads: [RUNNING], removed: [] });
			expect(store.downloads).toEqual(SHOWN);
		});
	});

	it("adds a new download and drops one that is gone", () => {
		const store = useDownloadsStore();
		store.applyWhole({ rev: 1, downloads: [RUNNING] });
		const other = { id: "d2", items: [{ item: 0 }] };
		store.applyChange({ rev: 2, downloads: [other], removed: ["d1"] });
		expect(store.downloads).toEqual([other]);
	});
});
