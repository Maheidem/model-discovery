/**
 * advanced-panel.test.ts — Maintenance & Help hub contract:
 * fixed 23-row frame, global maintenance rows only (no duplicate source list),
 * mentions version, storage path, and secret policy.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { ADVANCED_MAINTENANCE_ROWS, ADVANCED_PANEL_ROWS, buildAdvancedSnapshot } from "../extensions/ui/advanced-panel.ts";
import { BACK_KEY, frameHeight } from "@maheidem/pi-panel-kit";
import { modelDiscoveryVersion } from "../extensions/version.ts";

test("frame is fixed 23 rows and mentions version, storage, and the secret policy", () => {
	const built = buildAdvancedSnapshot({
		version: modelDiscoveryVersion(),
		storagePath: "~/.pi/agent/model-discovery.json",
		sourceCount: 3,
	});
	assert.equal(built.snapshot.title, "Maintenance & Help");
	const text = [...(built.snapshot.summaryLines ?? []), ...(built.snapshot.detailLines ?? [])].join("\n");
	assert.match(text, new RegExp(`v${modelDiscoveryVersion()}`));
	assert.match(text, /3 sources/);
	assert.match(text, /~\/\.pi\/agent\/model-discovery\.json/);
	assert.match(text, /--key-from-env/);
	assert.ok(ADVANCED_MAINTENANCE_ROWS.some((row) => row.key === "families-update"), "family data update has a row");
	assert.equal(frameHeight(built.snapshot), ADVANCED_PANEL_ROWS);
	const keys = built.snapshot.sections[0].rows.map((r) => r.key);
	assert.ok(keys.includes(BACK_KEY));
	assert.equal(built.snapshot.sections.length, 1, "no duplicated source list section");
	assert.equal(built.pages, 1);
});

test("surfaces storage diagnostic warning in detailLines when present", () => {
	const built = buildAdvancedSnapshot({
		version: modelDiscoveryVersion(),
		storagePath: "~/.pi/agent/model-discovery.json",
		notes: ["corrupt backup preserved"],
	});
	assert.equal(frameHeight(built.snapshot), ADVANCED_PANEL_ROWS);
	assert.match((built.snapshot.detailLines ?? []).join("\n"), /corrupt backup preserved/);
});
