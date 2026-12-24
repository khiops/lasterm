import type { InjectionKey, Ref } from "vue";

/**
 * The id of a setting row's label, which the control in the row is named by (#637). The label
 * is the row's, the control is a slot: without it, a switch or a select says nothing of what it
 * sets to a screen reader.
 */
export const SETTING_ROW_LABEL_ID: InjectionKey<string> = Symbol("setting-row-label-id");

/** The id of what says that the row's value is set at this scope, which describes the control; none when it is inherited. */
export const SETTING_ROW_STATE_ID: InjectionKey<Ref<string | undefined>> =
	Symbol("setting-row-state-id");
