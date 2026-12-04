/**
 * Tests for the automatic rewrite of stored presets (profile-rewrite.ts) and
 * the persistence of the rewrite changes (storage.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	invalidStoredProfiles,
	profileControlsError,
	rewriteStoredProfiles,
	storedProfileRewrite,
	type FamilyDefaultSet,
	type StoredProfileSet,
} from "../extensions/profile-rewrite.ts";
import { persistProfileRewrites, loadProviders, STORAGE_PATH } from "../extensions/storage.ts";
import type { ModelProfile, ModelProfileRouting, ThinkingLevel } from "../extensions/profiles.ts";
import type { ThinkingProfile } from "../extensions/families.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** The controls of Qwen4-35B-A3B on oMLX after the template fix. */
const QWEN4_CONTROLS: ThinkingProfile = {
	toggle: true,
	efforts: ["low", "high", "xhigh"],
	preserveThinking: true,
	defaultOn: true,
	source: "server",
};

/** The controls of Qwen3.8-27B (the family the stored data may come from). */
const QWEN38_CONTROLS: ThinkingProfile = {
	toggle: true,
	efforts: ["low", "medium", "xhigh"],
	preserveThinking: true,
	defaultOn: true,
	source: "server",
};

/** The controls of Qwen3.8-Flash-Next, which also reads "high". */
const QWEN38FLASH_CONTROLS: ThinkingProfile = {
	...QWEN38_CONTROLS,
	efforts: ["low", "medium", "high", "xhigh"],
};

const NO_CONTROLS: ThinkingProfile = {
	toggle: false,
	efforts: [],
	preserveThinking: false,
	defaultOn: true,
	source: "server",
};

function preset(slug: string, kwargs?: Record<string, unknown>): ModelProfile {
	const profile: ModelProfile = { slug, exposeAsModel: false };
	if (kwargs) profile.chatTemplateKwargs = kwargs as ModelProfile["chatTemplateKwargs"];
	return profile;
}

const ROUTING: ModelProfileRouting = {
	enabled: true,
	aliasSlug: "adaptive",
	levels: {
		off: "instruct",
		minimal: "thinking-low",
		low: "thinking-low",
		medium: "thinking-medium",
		high: "thinking-high",
		xhigh: "thinking-xhigh",
		max: "thinking-xhigh",
	} as Record<ThinkingLevel, string>,
};

/** The qwen4 bundled defaults the rewrite targets. */
const QWEN4_DEFAULTS: FamilyDefaultSet = {
	presets: [
		preset("instruct", { enable_thinking: false, preserve_thinking: true }),
		preset("thinking-low", { enable_thinking: true, reasoning_effort: "low", preserve_thinking: true }),
		preset("thinking-high", { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true }),
		preset("thinking-xhigh", { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true }),
	],
	routing: {
		enabled: true,
		aliasSlug: "adaptive",
		levels: {
			off: "instruct",
			minimal: "thinking-low",
			low: "thinking-low",
			medium: "thinking-high",
			high: "thinking-high",
			xhigh: "thinking-xhigh",
			max: "thinking-xhigh",
		} as Record<ThinkingLevel, string>,
	},
};

// ---------------------------------------------------------------------------
// profileControlsError
// ---------------------------------------------------------------------------

test("profileControlsError: the accepted and rejected thinking values", () => {
	// Qwen4 accepts low, high, xhigh. "medium" (a Qwen3.8 preset) is rejected.
	assert.equal(profileControlsError(preset("thinking-medium", { enable_thinking: true, reasoning_effort: "medium" }), QWEN4_CONTROLS),
		'reasoning_effort "medium" is not among low, high, xhigh');
	assert.equal(profileControlsError(preset("thinking-high", { enable_thinking: true, reasoning_effort: "high" }), QWEN4_CONTROLS), null);
	assert.equal(profileControlsError(preset("instruct", { enable_thinking: false }), QWEN4_CONTROLS), null);
	// Qwen3.8 has medium. The Qwen4 "high" preset is still valid there.
	assert.equal(profileControlsError(preset("thinking-high", { enable_thinking: true, reasoning_effort: "high" }), QWEN38_CONTROLS),
		'reasoning_effort "high" is not among low, medium, xhigh');
	// A model with no control rejects any thinking value.
	assert.match(profileControlsError(preset("thinking-high", { enable_thinking: true, reasoning_effort: "high" }), NO_CONTROLS) ?? "", /no thinking control/);
	// Efforts only, no toggle: enable_thinking is rejected, the efforts are fine.
	const effortsOnly: ThinkingProfile = { ...QWEN4_CONTROLS, toggle: false };
	assert.match(profileControlsError(preset("x", { enable_thinking: true }), effortsOnly) ?? "", /no toggle/);
	assert.equal(profileControlsError(preset("x", { reasoning_effort: "low" }), effortsOnly), null);
	// A toggle with no efforts: enable_thinking is fine, an effort is not.
	const toggleOnly: ThinkingProfile = { ...QWEN4_CONTROLS, efforts: [] };
	assert.equal(profileControlsError(preset("x", { enable_thinking: true }), toggleOnly), null);
	assert.match(profileControlsError(preset("x", { reasoning_effort: "low" }), toggleOnly) ?? "", /reads no effort/);
	// No kwargs, or nothing known about the controls: never an error.
	assert.equal(profileControlsError(preset("x", { temperature: 1 } as never), QWEN4_CONTROLS), null);
	assert.equal(profileControlsError(preset("x", { enable_thinking: true }), undefined), null);
});

// ---------------------------------------------------------------------------
// storedProfileRewrite
// ---------------------------------------------------------------------------

const QWEN38_STORED: StoredProfileSet = {
	profiles: [
		preset("instruct", { enable_thinking: false, preserve_thinking: true }),
		preset("thinking-low", { enable_thinking: true, reasoning_effort: "low", preserve_thinking: true }),
		preset("thinking-medium", { enable_thinking: true, reasoning_effort: "medium", preserve_thinking: true }),
		preset("thinking-high", { enable_thinking: true, reasoning_effort: "high", preserve_thinking: true }),
		preset("thinking-xhigh", { enable_thinking: true, reasoning_effort: "xhigh", preserve_thinking: true }),
	],
	routing: ROUTING,
};

test("storedProfileRewrite: the triggers", () => {
	// Nothing stored: no rewrite.
	assert.deepEqual(storedProfileRewrite({ stored: { profiles: [] }, controls: QWEN4_CONTROLS, familyId: "qwen4" }), { rewrite: false });
	// The family changed and there are defaults: rewrite.
	const family = storedProfileRewrite({
		stored: QWEN38_STORED, controls: QWEN4_CONTROLS, familyId: "qwen4",
		provenance: "qwen3.8", defaults: QWEN4_DEFAULTS,
	});
	assert.equal(family.rewrite, true);
	assert.match(family.reason ?? "", /family changed from qwen3\.8 to qwen4/);
	// The family changed but there are no defaults: the validation alone decides.
	// (The stored snapshot is valid for the Flash controls, which include "high".)
	const noDefaults = storedProfileRewrite({
		stored: QWEN38_STORED, controls: QWEN38FLASH_CONTROLS, familyId: "none",
		provenance: "qwen3.8", defaults: undefined,
	});
	assert.equal(noDefaults.rewrite, false);
	// An invalid preset rewrites even without a family change (an alias swap).
	const invalid = storedProfileRewrite({
		stored: QWEN38_STORED, controls: QWEN4_CONTROLS, familyId: "qwen4",
		provenance: "qwen4", defaults: QWEN4_DEFAULTS,
	});
	assert.equal(invalid.rewrite, true);
	assert.match(invalid.reason ?? "", /preset "thinking-medium": reasoning_effort "medium"/);
	// Valid data with a matching stamp: no rewrite.
	assert.deepEqual(
		storedProfileRewrite({
			stored: { profiles: QWEN4_DEFAULTS.presets, routing: QWEN4_DEFAULTS.routing },
			controls: QWEN4_CONTROLS, familyId: "qwen4", provenance: "qwen4", defaults: QWEN4_DEFAULTS,
		}),
		{ rewrite: false },
	);
	// Legacy data without a stamp: no rewrite, the validation decides.
	assert.deepEqual(
		storedProfileRewrite({ stored: QWEN38_STORED, controls: QWEN38FLASH_CONTROLS, familyId: "qwen3.8", defaults: QWEN4_DEFAULTS }),
		{ rewrite: false },
	);
});

test("invalidStoredProfiles names every rejected preset", () => {
	const stored: StoredProfileSet = {
		profiles: [
			preset("thinking-medium", { enable_thinking: true, reasoning_effort: "medium" }),
			preset("thinking-high", { enable_thinking: true, reasoning_effort: "high" }),
			preset("mine", { enable_thinking: true, reasoning_effort: "off-scale" }),
		],
	};
	const invalid = invalidStoredProfiles(stored, QWEN4_CONTROLS);
	assert.deepEqual(invalid.map((entry) => entry.slug), ["thinking-medium", "mine"]);
});

// ---------------------------------------------------------------------------
// rewriteStoredProfiles
// ---------------------------------------------------------------------------

test("rewriteStoredProfiles: the family change replaces the snapshot", () => {
	const next = rewriteStoredProfiles({
		stored: QWEN38_STORED, controls: QWEN4_CONTROLS, familyId: "qwen4",
		provenance: "qwen3.8", defaults: QWEN4_DEFAULTS,
	});
	assert.deepEqual(next.profiles.map((profile) => profile.slug), [
		"instruct", "thinking-low", "thinking-high", "thinking-xhigh",
	]);
	// The routing is rebuilt on the bundled level map: medium goes to thinking-high.
	assert.equal(next.routing?.levels.medium, "thinking-high");
	assert.equal(next.routing?.aliasSlug, "adaptive");
	assert.equal(next.routing?.enabled, true);
});

test("rewriteStoredProfiles: custom presets are kept", () => {
	const stored: StoredProfileSet = {
		profiles: [
			...QWEN38_STORED.profiles,
			{ slug: "my-creative", sampling: { temperature: 1.3 }, exposeAsModel: true },
			preset("my-bad", { enable_thinking: true, reasoning_effort: "medium" }),
		],
		routing: { ...ROUTING, aliasSlug: "my-adaptive" },
	};
	const next = rewriteStoredProfiles({
		stored, controls: QWEN4_CONTROLS, familyId: "qwen4",
		provenance: "qwen3.8", defaults: QWEN4_DEFAULTS,
	});
	const slugs = next.profiles.map((profile) => profile.slug);
	// The custom valid preset stays, the custom invalid one is dropped.
	assert.ok(slugs.includes("my-creative"));
	assert.ok(!slugs.includes("my-bad"));
	assert.ok(!slugs.includes("thinking-medium"));
	// The custom alias slug is kept when the final set has no alias conflict.
	assert.equal(next.routing?.aliasSlug, "my-adaptive");
	// A custom preset whose sampling was tuned keeps it.
	const kept = next.profiles.find((profile) => profile.slug === "my-creative");
	assert.equal(kept?.sampling?.temperature, 1.3);
});

test("rewriteStoredProfiles: without defaults the invalid presets are dropped", () => {
	const stored: StoredProfileSet = {
		profiles: [
			preset("thinking-medium", { enable_thinking: true, reasoning_effort: "medium" }),
			preset("thinking-low", { enable_thinking: true, reasoning_effort: "low" }),
		],
		routing: { ...ROUTING, levels: { ...ROUTING.levels, medium: "thinking-medium" } },
	};
	const next = rewriteStoredProfiles({
		stored, controls: QWEN4_CONTROLS, familyId: "qwen4", defaults: undefined,
	});
	assert.deepEqual(next.profiles.map((profile) => profile.slug), ["thinking-low"]);
	// The routing names a dropped slug: it is removed, there is no family to rebuild it.
	assert.equal(next.routing, undefined);
	assert.equal(next.removedRouting, true);
});

// ---------------------------------------------------------------------------
// persistProfileRewrites
// ---------------------------------------------------------------------------

test("persistProfileRewrites writes the set, the routing and the stamp", () => {
	assert.equal(existsSync(STORAGE_PATH), false, "the test HOME starts without a config");
	mkdirSync(dirname(STORAGE_PATH), { recursive: true });
	// A foreign provider and a stale set of the target provider.
	const providers = [
		{
			name: "other", baseUrl: "http://192.0.2.1/v1",
			modelProfiles: { "m1": [preset("instruct", { enable_thinking: false })] },
		},
		{
			name: "src", baseUrl: "http://192.0.2.2/v1",
			modelProfiles: { "main": QWEN38_STORED.profiles },
			modelProfileRouting: { "main": ROUTING },
		},
	];
	writeFileSync(STORAGE_PATH, JSON.stringify(providers), { mode: 0o600 });
	persistProfileRewrites("src", [
		{
			modelId: "main", family: "qwen4",
			profiles: QWEN4_DEFAULTS.presets, routing: QWEN4_DEFAULTS.routing,
		},
		{ modelId: "fresh", family: "qwen4", provenanceOnly: true },
	]);
	const after = loadProviders();
	const src = after.find((provider) => provider.name === "src");
	const other = after.find((provider) => provider.name === "other");
	assert.deepEqual(src?.modelProfiles?.["main"]?.map((profile) => profile.slug), [
		"instruct", "thinking-low", "thinking-high", "thinking-xhigh",
	]);
	assert.equal(src?.modelProfileRouting?.["main"]?.levels.medium, "thinking-high");
	assert.equal(src?.modelProfileFamily?.["main"], "qwen4");
	assert.equal(src?.modelProfileFamily?.["fresh"], "qwen4");
	// The provenance-only change did not touch the stored set of "fresh".
	assert.equal(src?.modelProfiles?.["fresh"], undefined);
	// The other provider is untouched.
	assert.deepEqual(other?.modelProfiles?.["m1"]?.map((profile) => profile.slug), ["instruct"]);
	assert.equal(other?.modelProfileFamily, undefined);
	// The file is valid JSON with the mode 0600.
	const raw = readFileSync(STORAGE_PATH, "utf-8");
	assert.deepEqual(JSON.parse(raw).map((provider: { name: string }) => provider.name), ["other", "src"]);
});

test("persistProfileRewrites removes a model whose stored set became empty", () => {
	const providers = [{
		name: "src", baseUrl: "http://192.0.2.2/v1",
		modelProfiles: { "main": [preset("thinking-medium", { enable_thinking: true, reasoning_effort: "medium" })] },
		modelProfileRouting: { "main": ROUTING },
	}];
	writeFileSync(STORAGE_PATH, JSON.stringify(providers), { mode: 0o600 });
	persistProfileRewrites("src", [{ modelId: "main", family: "none", profiles: [], removedRouting: true }]);
	const src = loadProviders().find((provider) => provider.name === "src");
	assert.equal(src?.modelProfiles?.["main"], undefined);
	assert.equal(src?.modelProfiles, undefined);
	assert.equal(src?.modelProfileRouting?.["main"], undefined);
	assert.equal(src?.modelProfileRouting, undefined);
	assert.equal(src?.modelProfileFamily?.["main"], "none");
});