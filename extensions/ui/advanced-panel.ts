/**
 * Maintenance & Help panel (pure builder).
 *
 * Global maintenance actions only (no duplicated source list — sources live on
 * Home and their settings live inside each Source's settings panel).
 * Fixed frame (`ADVANCED_PANEL_ROWS = 23`) so the composer never moves.
 */
import { BACK_KEY, padToFrame, type PanelRow, type PanelShortcut, type PanelSnapshot } from "@maheidem/pi-panel-kit";

/** Fixed frame height — maintenance & help hub. */
export const ADVANCED_PANEL_ROWS = 23;

export interface AdvancedPanelInput {
	version: string;
	/** Already redacted (`~/.pi/...`) — the host formats the path. */
	storagePath: string;
	/** Count of configured sources (shown in summary). */
	sourceCount?: number;
	/** Optional storage warning from `getStorageDiagnostic()`. */
	notes?: readonly string[];
}

export const ADVANCED_MAINTENANCE_ROWS: PanelRow[] = [
	{ key: "rescan-all", label: "Re-scan every source", value: "↻ refetch + re-register all", kind: "action" },
	{ key: "families-update", label: "Update model family data", value: "↻ fetch latest + re-register", kind: "action" },
	{ key: "doctor", label: "Diagnostics (Doctor)", value: "actionable health report ›", kind: "action" },
	{ key: "paths", label: "Storage location", value: "show config file path ›", kind: "action" },
	{ key: "help-verbs", label: "Command reference", value: "all /discover CLI verbs ›", kind: "action" },
];

const ADVANCED_SHORTCUTS: PanelShortcut[] = [
	{ key: "r", label: "rescan all", action: "rescan-all" },
	{ key: "d", label: "doctor", action: "doctor" },
	{ key: "q", label: "back", action: BACK_KEY },
];

export function buildAdvancedSnapshot(input: AdvancedPanelInput): { snapshot: PanelSnapshot; page: number; pages: number } {
	const backRow: PanelRow = { key: BACK_KEY, label: "Back to Model Discovery", value: "esc", kind: "action", valueStyle: "muted" };
	const diagnostic = input.notes?.[0];
	const countSuffix =
		input.sourceCount !== undefined
			? ` · ${input.sourceCount} source${input.sourceCount === 1 ? "" : "s"}`
			: "";
	return {
		snapshot: padToFrame(
			{
				title: "Maintenance & Help",
				summaryLines: [
					`Model Discovery v${input.version}${countSuffix}`,
					`storage: ${input.storagePath}`,
				],
				sections: [
					{ title: "Maintenance", rows: [...ADVANCED_MAINTENANCE_ROWS, backRow] },
				],
				detailLines: [
					diagnostic ?? "secrets: masked entry or --key-from-env · per-source config lives on each Source",
					"destructive rows need two presses in TUI or --yes in headless commands",
				],
				idleMessage: "pick an action · esc returns to Model Discovery",
				shortcuts: ADVANCED_SHORTCUTS,
			},
			ADVANCED_PANEL_ROWS,
		),
		page: 0,
		pages: 1,
	};
}
