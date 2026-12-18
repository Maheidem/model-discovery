/**
 * home.test.ts — fixed 23-row home dashboard contract:
 *   - Compact 4-action Actions section gives up to 9–10 visible source rows.
 *   - Overflowing sources paginate cleanly with page:prev / page:next.
 *   - Health idleMessage omits zero buckets.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { frameHeight } from "@maheidem/pi-panel-kit";
import {
	buildHomePanel,
	buildHomeSnapshot,
	formatAge,
	HOME_ACTION_ROWS,
	HOME_PANEL_ROWS,
	homePanelRowCount,
	type HomeSnapshotInput,
	type HomeSourceInput,
} from "../extensions/ui/home.ts";
import { modelDiscoveryVersion } from "../extensions/version.ts";

function source(name: string, over: Partial<HomeSourceInput> = {}): HomeSourceInput {
	return { name, baseUrl: `http://${name}:8080`, serverType: "llama.cpp", modelCount: 3, availability: "ready", ...over };
}

function input(sources: HomeSourceInput[], over: Partial<HomeSnapshotInput> = {}): HomeSnapshotInput {
	return {
		version: modelDiscoveryVersion(),
		sources,
		storageLine: "~/.pi/agent/model-discovery.json",
		scanLine: "last scan 12m ago",
		...over,
	};
}

test("frame is exactly HOME_PANEL_ROWS for 0..16 sources and with diagnostics/adaptive lines", () => {
	for (let n = 0; n <= 16; n++) {
		const sources = Array.from({ length: n }, (_, i) => source(`p${i}`));
		assert.equal(homePanelRowCount(input(sources)), HOME_PANEL_ROWS, `height with ${n} sources`);
		assert.equal(frameHeight(buildHomeSnapshot(input(sources))), HOME_PANEL_ROWS, `frameHeight with ${n} sources`);
		assert.equal(
			homePanelRowCount(input(sources, { diagnostic: "writable storage failed" })),
			HOME_PANEL_ROWS,
			`height with ${n} sources + diagnostic`,
		);
		assert.equal(
			homePanelRowCount(input(sources, { adaptiveLine: "4 preset(s) configured" })),
			HOME_PANEL_ROWS,
			`height with ${n} sources + adaptive`,
		);
	}
});

test("home shows up to 10 sources directly and paginates beyond that without growing the frame", () => {
	const eight = Array.from({ length: 8 }, (_, i) => source(`p${i}`));
	const built8 = buildHomePanel(input(eight));
	assert.equal(built8.pages, 1);
	assert.equal(built8.snapshot.sections[0].rows.length, 8);

	const many = Array.from({ length: 14 }, (_, i) => source(`p${i}`));
	const page0 = buildHomePanel(input(many, { page: 0 }));
	assert.ok(page0.pages >= 2, "14 sources must paginate on a 23-row frame");
	assert.equal(frameHeight(page0.snapshot), HOME_PANEL_ROWS);
	const keys0 = page0.snapshot.sections[0].rows.map((r) => r.key);
	assert.ok(keys0.includes("page:next"), "page 0 offers page:next");
	assert.ok(!keys0.includes("page:prev"), "page 0 omits page:prev");

	const last = buildHomePanel(input(many, { page: page0.pages - 1 }));
	assert.equal(frameHeight(last.snapshot), HOME_PANEL_ROWS);
	assert.ok(last.snapshot.sections[0].rows.some((r) => r.key === "page:prev"), "last page offers page:prev");
});

test("summary carries version, counts, storage and scan lines", () => {
	const snap = buildHomeSnapshot(
		input([source("local"), source("box", { availability: "degraded" })], { scanLine: "last scan 2h ago" }),
	);
	const text = [...(snap.summaryLines ?? []), ...(snap.detailLines ?? [])].join("\n");
	assert.match(text, new RegExp(`v${modelDiscoveryVersion()}`));
	assert.match(text, /2 sources · 6 models/);
	assert.match(text, /~\/\.pi\/agent\/model-discovery\.json/);
	assert.match(text, /last scan 2h ago/);
});

test("health idle message states non-zero counts in words and omits zero buckets", () => {
	const all = buildHomeSnapshot(
		input([
			source("a"),
			source("b", { availability: "degraded" }),
			source("c", { availability: "unavailable" }),
			source("d", { availability: "unscanned" }),
		]),
	);
	assert.equal(all.idleMessage, "1 ready · 1 cached · 1 unavailable · 1 not scanned");

	const standby = buildHomeSnapshot(input([source("a"), source("desk", { availability: "standby" })]));
	assert.equal(standby.idleMessage, "1 ready · 1 engine not running");
	assert.doesNotMatch(standby.idleMessage ?? "", /0 cached|0 unavailable|0 not scanned/);
	const row = standby.sections.flatMap((section) => section.rows).find((item) => item.key === "source:desk");
	assert.match(row?.value ?? "", /^◌ engine not running · /);

	const unknown = buildHomeSnapshot(input([source("desk", { availability: "unknown" })]));
	assert.equal(unknown.idleMessage, "1 engine state unknown");
	assert.match(
		unknown.sections.flatMap((section) => section.rows).find((item) => item.key === "source:desk")?.value ?? "",
		/^\? engine state unknown · /,
	);
});

test("every home action key is unique and compact (4 actions)", () => {
	const keys = HOME_ACTION_ROWS.map((row) => row.key);
	assert.equal(new Set(keys).size, keys.length);
	assert.equal(keys.length, 4);
});

test("formatAge formats all buckets and the unknown case", () => {
	const now = Date.UTC(2026, 8, 8, 12, 0, 0);
	assert.equal(formatAge(now - 30_000, now), "30s ago");
	assert.equal(formatAge(now - 5 * 60_000, now), "5m ago");
	assert.equal(formatAge(now - 3 * 3_600_000, now), "3h ago");
	assert.equal(formatAge(undefined, now), "never scanned");
});
