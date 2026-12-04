/**
 * Automatic rewrite of stored presets (profile-rewrite.ts).
 *
 * Stored model profiles are a snapshot of the family defaults at the time
 * they were saved. Two facts make such a snapshot stale:
 *
 * 1. The model resolves to a different family than the one the stored data
 *    was built for (a rescan, or a hard family setting, changed the family).
 * 2. A stored preset sends a thinking value that the model's current
 *    thinking controls reject (the server report changed, an alias swapped
 *    to a model with different controls, or the family changed).
 *
 * When either happens at registration, the stored set is rewritten from the
 * current family defaults: the bundled presets replace the stored ones with
 * the same slug, and the routing is rebuilt on the bundled level map. Stored
 * presets with a custom slug and valid thinking values are kept. This module
 * is pure logic; the file I/O is in `storage.ts` (`persistProfileRewrites`).
 */
import type { ModelProfile, ModelProfileRouting } from "./profiles.ts";
import type { ThinkingProfile } from "./families.ts";

/** The stored set of one model, as it is in the config. */
export interface StoredProfileSet {
	profiles: ModelProfile[];
	routing?: ModelProfileRouting;
}

/** The bundled defaults of one model (`resolved.defaults` of `resolveModel`). */
export interface FamilyDefaultSet {
	presets: ModelProfile[];
	routing: ModelProfileRouting;
}

export interface RewriteInput {
	/** The stored set of the model. Empty means there is nothing stored. */
	stored: StoredProfileSet;
	/** The thinking controls the model accepts now. `undefined` = nothing is known. */
	controls: ThinkingProfile | undefined;
	/** The family id the model resolves to now, or `"none"`. */
	familyId: string;
	/** The family id the stored data was stamped with. Not set = legacy data. */
	provenance?: string;
	/** The bundled defaults to rewrite to. Not set = no family defaults (no family, or the defaults are off). */
	defaults?: FamilyDefaultSet;
}

export interface RewriteDecision {
	rewrite: boolean;
	/** Why the rewrite happens. One line for the log. */
	reason?: string;
}

/** The error of one stored preset against the current controls, or `null`. */
export function profileControlsError(
	profile: ModelProfile,
	controls: ThinkingProfile | undefined,
): string | null {
	const kwargs = profile.chatTemplateKwargs;
	if (!kwargs) return null;
	// Nothing is known about the controls: do not touch the preset.
	if (controls === undefined) return null;
	const sendsEffort = kwargs.reasoning_effort !== undefined;
	const sendsToggle = kwargs.enable_thinking !== undefined;
	if (!sendsEffort && !sendsToggle) return null;
	if (controls.toggle && controls.efforts.length === 0) {
		return sendsEffort
			? `reasoning_effort "${kwargs.reasoning_effort}" but the template reads no effort`
			: null;
	}
	if (!controls.toggle && controls.efforts.length > 0) {
		return sendsToggle
			? "enable_thinking but the model has no toggle"
			: sendsEffort && !controls.efforts.includes(kwargs.reasoning_effort as string)
				? `reasoning_effort "${kwargs.reasoning_effort}" is not among ${controls.efforts.join(", ")}`
				: null;
	}
	if (!controls.toggle && controls.efforts.length === 0) {
		return "a thinking value but the model has no thinking control";
	}
	// Toggle with efforts: both fields are valid, the effort must be accepted.
	if (sendsEffort && !controls.efforts.includes(kwargs.reasoning_effort as string)) {
		return `reasoning_effort "${kwargs.reasoning_effort}" is not among ${controls.efforts.join(", ")}`;
	}
	return null;
}

/** The stored presets that the current controls reject. */
export function invalidStoredProfiles(
	stored: StoredProfileSet,
	controls: ThinkingProfile | undefined,
): { slug: string; error: string }[] {
	const invalid: { slug: string; error: string }[] = [];
	for (const profile of stored.profiles) {
		const error = profileControlsError(profile, controls);
		if (error) invalid.push({ slug: profile.slug, error });
	}
	return invalid;
}

/**
 * Decide whether the stored set of one model must be rewritten at
 * registration. A family change rewrites only when there are family defaults
 * to rewrite to; without defaults the validation alone decides (invalid
 * presets are dropped, the rest is kept).
 */
export function storedProfileRewrite(input: RewriteInput): RewriteDecision {
	const { stored, controls, familyId, provenance, defaults } = input;
	if (stored.profiles.length === 0 && stored.routing === undefined) {
		return { rewrite: false };
	}
	if (provenance !== undefined && provenance !== familyId) {
		if (defaults) {
			return { rewrite: true, reason: `the family changed from ${provenance} to ${familyId}` };
		}
		// No defaults to rewrite to: stamp the new family and let the validation decide.
		const invalid = invalidStoredProfiles(stored, controls);
		return invalid.length > 0
			? { rewrite: true, reason: `preset "${invalid[0].slug}": ${invalid[0].error}` }
			: { rewrite: false };
	}
	const invalid = invalidStoredProfiles(stored, controls);
	if (invalid.length > 0) {
		return { rewrite: true, reason: `preset "${invalid[0].slug}": ${invalid[0].error}` };
	}
	return { rewrite: false };
}

/**
 * Rewrite the stored set from the current family defaults.
 *
 * The stored presets with a slug of the new defaults are replaced by the
 * bundled presets. Stored presets the controls reject are dropped, also with
 * a custom slug. The rest is kept. The routing is rebuilt on the bundled
 * level map, keeping a custom alias slug when the final preset set has it.
 *
 * Without family defaults the rewrite drops the invalid presets and keeps
 * the rest; a routing that then names a dropped slug is removed (there is no
 * family to rebuild it from).
 */
export function rewriteStoredProfiles(
	input: RewriteInput,
): { profiles: ModelProfile[]; routing?: ModelProfileRouting; removedRouting?: boolean } {
	const { stored, controls, defaults } = input;
	const kept = stored.profiles.filter((profile) => {
		if (defaults?.presets.some((preset) => preset.slug === profile.slug)) return false;
		return profileControlsError(profile, controls) === null;
	});
	if (!defaults) {
		const slugs = new Set(kept.map((profile) => profile.slug));
		const routing =
			stored.routing === undefined
				? undefined
				: Object.values(stored.routing.levels).every((slug) => slugs.has(slug))
					? stored.routing
					: undefined;
		return { profiles: kept, routing, removedRouting: stored.routing !== undefined && routing === undefined };
	}
	const profiles = [...kept, ...defaults.presets];
	// A custom alias slug is kept when it does not collide with a preset slug
	// (the rule of `applyFamilyDefaults`).
	const aliasSlug =
		stored.routing?.aliasSlug !== undefined && !profiles.some((profile) => profile.slug === stored.routing?.aliasSlug)
			? stored.routing.aliasSlug
			: defaults.routing.aliasSlug;
	return {
		profiles,
		routing: {
			enabled: stored.routing?.enabled ?? true,
			aliasSlug,
			levels: { ...defaults.routing.levels },
		},
	};
}