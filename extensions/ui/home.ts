/**
 * ui/home.ts — home dashboard snapshot model.
 *
 * Pure derivation: domain state goes in, `PanelSnapshot` comes out. No storage
 * reads, no network, no `index.ts` imports — every screen is testable without a
 * TTY and without touching `$HOME`.
 *
 * Fixed-height contract (`HOME_PANEL_ROWS = 23`):
 *   - `HOME_ACTION_ROWS` stays compact (4 global actions), leaving up to 9–10
 *     visible source rows directly on the home screen.
 *   - Overflowing sources paginate cleanly with the kit's `pageRows` controls
 *     (`page:prev` / `page:next`), so the frame never grows and never hides
 *     sources behind a dead "+N more" row.
 *   - Blank padding stays inside the border via `padToFrame`.
 */

import {
	pageRows,
	padToFrame,
	type PanelRow,
	type PanelSection,
	type PanelShortcut,
	type PanelSnapshot,
	type PanelValueStyle,
	type RowPage,
} from "@maheidem/pi-panel-kit";

/** Fixed frame height for the home dashboard (rows, including both borders). */
export const HOME_PANEL_ROWS = 23;

/**
 * `standby` = the engine of the source does not run; the cached catalogue is in use.
 * `unknown` = llama-swap did not say which engine runs; no scan was made.
 */
export type HomeAvailability = "ready" | "degraded" | "unavailable" | "unscanned" | "standby" | "unknown";

/** One configured provider, already flattened by the host from storage. */
export interface HomeSourceInput {
	name: string;
	baseUrl: string;
	serverType: string;
	modelCount: number;
	availability: HomeAvailability;
}

/** Everything the home snapshot needs; the host reads storage once. */
export interface HomeSnapshotInput {
	version: string;
	sources: readonly HomeSourceInput[];
	/** Already home-relative, e.g. `~/.pi/agent/model-discovery.json`. */
	storageLine: string;
	/** e.g. `last scan 12m ago` / `never scanned`. */
	scanLine: string;
	/** Optional summary line (for example active custom presets count). */
	adaptiveLine?: string;
	/** Storage warning from `getStorageDiagnostic()`, if any. */
	diagnostic?: string;
	/** 0-based page for the Sources window. */
	page?: number;
}

export interface BuiltHomePanel {
	snapshot: PanelSnapshot;
	page: number;
	pages: number;
}

/** Glyph + word pairs: status is never colour-alone. */
const AVAILABILITY: Record<HomeAvailability, { glyph: string; style: PanelValueStyle; label?: string }> = {
	standby: { glyph: "◌", style: "muted", label: "engine not running" },
	unknown: { glyph: "?", style: "warning", label: "engine state unknown" },
	ready: { glyph: "✓", style: "success" },
	degraded: { glyph: "⚠", style: "warning" },
	unavailable: { glyph: "✗", style: "error" },
	unscanned: { glyph: "○", style: "muted" },
};

/** Global actions on Home — kept compact so Sources get most of the 23-row frame. */
export const HOME_ACTION_ROWS: readonly PanelRow[] = [
	{ key: "source:add", label: "Add source…", value: "+ endpoint URL", kind: "action" },
	{ key: "source:scan-local", label: "Scan localhost…", value: "find local servers ›", kind: "action" },
	{ key: "discover", label: "Re-scan all sources", value: "↻ refresh online sources", kind: "action" },
	{ key: "doctor", label: "Diagnostics (Doctor)", value: "health & warnings ›", kind: "action" },
	{ key: "configure-advanced", label: "Maintenance & Help…", value: "families, paths, CLI ›", kind: "action" },
];

/** Shortcut footer — fits the narrowest supported width (62 cols). */
export const HOME_SHORTCUTS: readonly PanelShortcut[] = [
	{ key: "s", label: "scan", action: "source:scan-local" },
	{ key: "r", label: "rescan", action: "discover" },
	{ key: "a", label: "add", action: "source:add" },
	{ key: "d", label: "doctor", action: "doctor" },
	{ key: "q", label: "close", action: "close" },
];

export function formatAge(timestamp: number | undefined, now = Date.now()): string {
	if (!timestamp || !Number.isFinite(timestamp)) return "never scanned";
	const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours}h ago`;
	return new Date(timestamp).toLocaleDateString();
}

export function sourceRow(source: HomeSourceInput): PanelRow {
	const status = AVAILABILITY[source.availability] ?? AVAILABILITY.unscanned;
	const models = `${source.modelCount} model${source.modelCount === 1 ? "" : "s"}`;
	return {
		key: `source:${source.name}`,
		label: source.name,
		value: `${status.glyph} ${status.label ?? source.availability} · ${source.serverType} · ${models} ›`,
		valueStyle: status.style,
		kind: "action",
	};
}

/** Rows consumed by everything except the Sources window and inside-border padding. */
export function homeChromeRows(input: HomeSnapshotInput): number {
	const summaryCount = 2 + (input.diagnostic ? 1 : 0);
	const detailCount = input.adaptiveLine ? 1 : 0;
	const sectionHeaders = 2; // Sources + Actions
	return (
		1 /* top border */ +
		summaryCount +
		sectionHeaders +
		HOME_ACTION_ROWS.length +
		detailCount +
		1 /* message line */ +
		(HOME_SHORTCUTS.length ? 1 : 0) +
		1 /* navigation line */ +
		1 /* bottom border */
	);
}

/** Rows available for the Sources window inside the fixed 23-row frame. */
export function homeSourceWindow(input: HomeSnapshotInput, rows = HOME_PANEL_ROWS): number {
	return Math.max(1, rows - homeChromeRows(input));
}

function healthIdleMessage(sources: readonly HomeSourceInput[]): string {
	if (!sources.length) return "no sources configured · press s to scan localhost or a to add one";
	const counts = {
		ready: 0,
		degraded: 0,
		unavailable: 0,
		unscanned: 0,
		standby: 0,
		unknown: 0,
	};
	for (const s of sources) counts[s.availability]++;
	const parts: string[] = [];
	if (counts.ready) parts.push(`${counts.ready} ready`);
	if (counts.degraded) parts.push(`${counts.degraded} cached`);
	if (counts.unavailable) parts.push(`${counts.unavailable} unavailable`);
	if (counts.unscanned) parts.push(`${counts.unscanned} not scanned`);
	if (counts.standby) parts.push(`${counts.standby} engine not running`);
	if (counts.unknown) parts.push(`${counts.unknown} engine state unknown`);
	return parts.join(" · ");
}

/** Home dashboard builder returning both the fixed-height snapshot and pagination metadata. */
export function buildHomePanel(input: HomeSnapshotInput): BuiltHomePanel {
	const models = input.sources.reduce((total, s) => total + s.modelCount, 0);
	const summaryLines = [
		`Model Discovery v${input.version} · ${input.sources.length} source${
			input.sources.length === 1 ? "" : "s"
		} · ${models} model${models === 1 ? "" : "s"}`,
		`${input.storageLine} · ${input.scanLine}`,
		...(input.diagnostic ? [`⚠ ${input.diagnostic}`] : []),
	];

	const budget = homeSourceWindow(input);
	let window: RowPage;
	const sourceSection: PanelSection = {
		title: input.sources.length ? `Sources (${input.sources.length})` : "Sources",
		rows: [],
	};
	if (!input.sources.length) {
		window = { rows: [], page: 0, pages: 1, hidden: 0 };
		sourceSection.rows.push({
			key: "source:none",
			label: "No sources configured",
			value: "press s to scan localhost or a to add one",
			kind: "info",
			valueStyle: "muted",
		});
	} else {
		window = pageRows(input.sources.map(sourceRow), budget, input.page ?? 0);
		sourceSection.rows.push(...window.rows);
	}

	const actionRows = !input.sources.length
		? [
				{
					key: "source:scan-local",
					label: "Scan localhost…",
					value: "find running local servers ›",
					valueStyle: "accent" as const,
					kind: "action" as const,
				},
				...HOME_ACTION_ROWS.filter((row) => row.key !== "source:scan-local").map((row) => ({ ...row })),
			]
		: HOME_ACTION_ROWS.map((row) => ({ ...row }));

	const sections: PanelSection[] = [
		sourceSection,
		{ title: "Actions", rows: actionRows },
	];
	const pageSuffix = window.pages > 1 ? ` · page ${window.page + 1}/${window.pages}` : "";
	const snapshot = padToFrame(
		{
			title: "Model Discovery",
			summaryLines,
			sections,
			detailLines: input.adaptiveLine ? [input.adaptiveLine] : [],
			idleMessage: `${healthIdleMessage(input.sources)}${pageSuffix}`,
			shortcuts: HOME_SHORTCUTS.map((shortcut) => ({ ...shortcut })),
		},
		HOME_PANEL_ROWS,
	);
	return { snapshot, page: window.page, pages: window.pages };
}

/** Convenience wrapper returning only the fixed-height `PanelSnapshot`. */
export function buildHomeSnapshot(input: HomeSnapshotInput): PanelSnapshot {
	return buildHomePanel(input).snapshot;
}

/** Natural rendered height for a snapshot — the fixed-height invariant under test. */
export function homePanelRowCount(input: HomeSnapshotInput): number {
	const snapshot = buildHomeSnapshot(input);
	const rows = snapshot.sections.reduce((total, section) => total + section.rows.length, 0);
	return (
		1 /* top */ +
		(snapshot.summaryLines?.length ?? 0) +
		snapshot.sections.length /* one header per section */ +
		rows +
		(snapshot.detailLines?.length ?? 0) +
		1 /* message */ +
		(snapshot.shortcuts?.length ? 1 : 0) +
		1 /* navigation */ +
		1 /* bottom */
	);
}
