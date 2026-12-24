/**
 * The rows selected in a list, by name (#840): a refresh or another order keeps them, and what
 * they are selected in ends them. The range of a Shift gesture runs from the last row selected
 * alone or toggled.
 */
import { type Ref, ref, shallowRef } from "vue";

export function useNameSelection(names: Readonly<Ref<readonly string[]>>) {
	const selected = shallowRef<ReadonlySet<string>>(new Set());
	/** Every row shown was taken at once, and no other selection was started since. */
	const tookAll = ref(false);
	let anchor: string | null = null;
	let within: string | null = null;

	function only(index: number): void {
		const name = names.value[index];
		if (name === undefined) return;
		selected.value = new Set([name]);
		anchor = name;
		tookAll.value = false;
	}

	function toggle(index: number): void {
		const name = names.value[index];
		if (name === undefined) return;
		const next = new Set(selected.value);
		if (!next.delete(name)) next.add(name);
		selected.value = next;
		anchor = name;
	}

	/** From the anchor to `to`; from `from` when nothing was selected before. */
	function extend(to: number, from: number): void {
		const known = anchor === null ? -1 : names.value.indexOf(anchor);
		const start = known === -1 ? from : known;
		if (known === -1) anchor = names.value[from] ?? null;
		selected.value = new Set(names.value.slice(Math.min(start, to), Math.max(start, to) + 1));
		tookAll.value = false;
	}

	/** Every row; a range then runs from `from`, the current one. */
	function all(from: number): void {
		selected.value = new Set(names.value);
		anchor = names.value[from] ?? null;
		tookAll.value = true;
	}

	function clear(): void {
		selected.value = new Set();
		anchor = null;
		tookAll.value = false;
	}

	/** The names now listed in `place`: the same place keeps what it still has, another ends it. */
	function listed(place: string): void {
		if (within !== place) {
			within = place;
			clear();
			return;
		}
		const still = new Set(names.value);
		selected.value = new Set([...selected.value].filter((name) => still.has(name)));
	}

	return { selected, tookAll, only, toggle, extend, all, clear, listed };
}
