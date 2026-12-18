/**
 * One-time schema v2 → v3 migration for base-model-first adaptive defaults.
 *
 * Pure module (no file I/O):
 *   1. Removes stored `modelProfiles` + `modelProfileRouting` (`@adaptive`)
 *      copies that are 100% redundant with the base model's built-in adaptive
 *      defaults (never touches custom sampling, custom efforts, custom alias
 *      slugs, explicit `preserve_thinking: false`, or fixed aliases with
 *      `exposeAsModel !== false`).
 *   2. Prunes orphaned `modelProfiles` / `modelProfileRouting` /
 *      `modelProfileFamily` entries for models no longer present in the
 *      provider's cached catalogue (only when `cachedModels` is non-empty).
 *   3. Rewrites matching `@adaptive` references in Pi's `settings.json`
 *      (`defaultModel`, `enabledModels`, `modelThinkingLevels`) to the base
 *      model id so the user's selected default/enabled models never break.
 */

import type { FamilyRegistry } from "./families.ts";
import { resolveModel } from "./model-plan.ts";
import { THINKING_LEVELS, type ModelProfile, type ModelProfileRouting } from "./profiles.ts";
import { extractModelConfig } from "./providers.ts";
import type { DiscoveredProvider } from "./storage.ts";

/** Current profile schema version. Providers below this run v2 → v3 once when cachedModels exists. */
export const PROFILE_SCHEMA_VERSION = 3;

export interface MigratedAlias {
	providerName: string;
	modelId: string;
	aliasSlug: string;
	reason: "redundant-defaults" | "orphan";
}

export interface V3MigrationResult {
	/** True when at least one provider had its version bumped or data cleaned. */
	changed: boolean;
	/** True when profiles/routing were actually removed (triggers `.bak` creation). */
	removedData: boolean;
	migratedAliases: MigratedAlias[];
	prunedOrphans: MigratedAlias[];
}

function compactObject(obj: Record<string, unknown> | undefined): Record<string, unknown> {
	if (!obj) return {};
	return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
}

function sameFlatObject(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	return aKeys.every((key) => a[key] === b[key]);
}

function matchesBundledPreset(stored: ModelProfile, bundled: ModelProfile): boolean {
	// Never remove presets exposed as fixed aliases in /model.
	if (stored.exposeAsModel !== false) return false;
	if (!sameFlatObject(compactObject(stored.sampling as Record<string, unknown> | undefined), compactObject(bundled.sampling as Record<string, unknown> | undefined))) {
		return false;
	}
	const sk = compactObject(stored.chatTemplateKwargs as Record<string, unknown> | undefined);
	const bk = compactObject(bundled.chatTemplateKwargs as Record<string, unknown> | undefined);
	if (sk.enable_thinking !== bk.enable_thinking) return false;
	if (sk.reasoning_effort !== bk.reasoning_effort) return false;
	// An explicit `preserve_thinking: false` is a customization; omitted when bundled is true is a pre-0.15 copy.
	const preserveMatch =
		sk.preserve_thinking === bk.preserve_thinking ||
		(sk.preserve_thinking === undefined && bk.preserve_thinking === true);
	if (!preserveMatch) return false;
	// Any unknown/extra kwarg counts as a customization.
	for (const key of Object.keys(sk)) {
		if (key !== "enable_thinking" && key !== "reasoning_effort" && key !== "preserve_thinking") {
			if (sk[key] !== bk[key]) return false;
		}
	}
	return true;
}

function matchesBundledRouting(stored: ModelProfileRouting | undefined, bundled: ModelProfileRouting): boolean {
	if (!stored) return true;
	if (stored.aliasSlug !== bundled.aliasSlug) return false;
	return THINKING_LEVELS.every((level) => stored.levels[level] === bundled.levels[level]);
}

/**
 * True when a model's stored presets and optional routing are completely
 * redundant with the base model's active adaptive defaults.
 */
export function isRedundantBundledProfileSet(
	storedProfiles: readonly ModelProfile[] | undefined,
	storedRouting: ModelProfileRouting | undefined,
	defaults: { presets: readonly ModelProfile[]; routing: ModelProfileRouting },
): boolean {
	if (!storedProfiles || storedProfiles.length === 0) return false;
	if (storedProfiles.length !== defaults.presets.length) return false;
	const bySlug = new Map(defaults.presets.map((preset) => [preset.slug, preset]));
	const seen = new Set<string>();
	for (const stored of storedProfiles) {
		if (seen.has(stored.slug)) return false;
		seen.add(stored.slug);
		const bundled = bySlug.get(stored.slug);
		if (!bundled || !matchesBundledPreset(stored, bundled)) return false;
	}
	return matchesBundledRouting(storedRouting, defaults.routing);
}

function pruneEmpty<T extends Record<string, unknown>>(record: T | undefined): T | undefined {
	return record && Object.keys(record).length > 0 ? record : undefined;
}

/**
 * Migrate one provider in place from schema < 3 to schema 3.
 * Providers without `cachedModels` are skipped (deferred until a catalogue exists).
 */
export function migrateProviderToV3(provider: DiscoveredProvider, registry: FamilyRegistry): V3MigrationResult {
	if ((provider.profileSchemaVersion ?? 0) >= PROFILE_SCHEMA_VERSION) {
		return { changed: false, removedData: false, migratedAliases: [], prunedOrphans: [] };
	}
	if (!provider.cachedModels?.length) {
		return { changed: false, removedData: false, migratedAliases: [], prunedOrphans: [] };
	}

	const cachedById = new Map<string, Record<string, unknown>>();
	for (const raw of provider.cachedModels) {
		const id = String(raw.id ?? "");
		if (id) cachedById.set(id, raw);
	}

	const modelIds = new Set<string>([
		...Object.keys(provider.modelProfiles ?? {}),
		...Object.keys(provider.modelProfileRouting ?? {}),
		...Object.keys(provider.modelProfileFamily ?? {}),
	]);

	const migratedAliases: MigratedAlias[] = [];
	const prunedOrphans: MigratedAlias[] = [];
	const serverType = provider.serverType ?? "OpenAI-compatible";

	for (const modelId of modelIds) {
		const raw = cachedById.get(modelId);
		const routing = provider.modelProfileRouting?.[modelId];
		if (!raw) {
			if (provider.modelProfiles) delete provider.modelProfiles[modelId];
			if (provider.modelProfileRouting) delete provider.modelProfileRouting[modelId];
			if (provider.modelProfileFamily) delete provider.modelProfileFamily[modelId];
			prunedOrphans.push({
				providerName: provider.name,
				modelId,
				aliasSlug: routing?.aliasSlug ?? "adaptive",
				reason: "orphan",
			});
			continue;
		}
		const resolved = resolveModel(provider, extractModelConfig(raw), registry, serverType);
		if (!resolved.defaultsOn || !resolved.defaults) continue;
		const storedProfiles = provider.modelProfiles?.[modelId];
		if (isRedundantBundledProfileSet(storedProfiles, routing, resolved.defaults)) {
			if (provider.modelProfiles) delete provider.modelProfiles[modelId];
			if (provider.modelProfileRouting) delete provider.modelProfileRouting[modelId];
			if (provider.modelProfileFamily) delete provider.modelProfileFamily[modelId];
			migratedAliases.push({
				providerName: provider.name,
				modelId,
				aliasSlug: routing?.aliasSlug ?? resolved.defaults.routing.aliasSlug,
				reason: "redundant-defaults",
			});
		}
	}

	provider.modelProfiles = pruneEmpty(provider.modelProfiles);
	provider.modelProfileRouting = pruneEmpty(provider.modelProfileRouting);
	provider.modelProfileFamily = pruneEmpty(provider.modelProfileFamily);
	provider.profileSchemaVersion = PROFILE_SCHEMA_VERSION;

	return {
		changed: true,
		removedData: migratedAliases.length > 0 || prunedOrphans.length > 0,
		migratedAliases,
		prunedOrphans,
	};
}

/** Migrate all eligible providers in place and aggregate the result. */
export function migrateProvidersToV3(providers: DiscoveredProvider[], registry: FamilyRegistry): V3MigrationResult {
	let changed = false;
	let removedData = false;
	const migratedAliases: MigratedAlias[] = [];
	const prunedOrphans: MigratedAlias[] = [];
	for (const provider of providers) {
		const r = migrateProviderToV3(provider, registry);
		if (r.changed) changed = true;
		if (r.removedData) removedData = true;
		migratedAliases.push(...r.migratedAliases);
		prunedOrphans.push(...r.prunedOrphans);
	}
	return { changed, removedData, migratedAliases, prunedOrphans };
}

/**
 * Rewrite Pi's `settings.json` references (`defaultModel`, `enabledModels`,
 * `modelThinkingLevels`) from migrated `@adaptive` aliases to their base model.
 * Pure: returns `{ changed, next }` without touching disk.
 */
export function rewriteSettingsAdaptiveRefs(
	settings: Record<string, unknown>,
	migrated: readonly MigratedAlias[],
): { changed: boolean; next: Record<string, unknown> } {
	if (!migrated.length) return { changed: false, next: settings };
	const byQualified = new Map<string, string>();
	const byProviderAndModel = new Map<string, string>();
	for (const item of migrated) {
		if (item.reason !== "redundant-defaults") continue;
		const aliasId = `${item.modelId}@${item.aliasSlug}`;
		byQualified.set(`${item.providerName}/${aliasId}`, `${item.providerName}/${item.modelId}`);
		byProviderAndModel.set(`${item.providerName}\0${aliasId}`, item.modelId);
	}
	if (byQualified.size === 0) return { changed: false, next: settings };

	let changed = false;
	const next: Record<string, unknown> = { ...settings };

	if (typeof settings.defaultProvider === "string" && typeof settings.defaultModel === "string") {
		const replacement = byProviderAndModel.get(`${settings.defaultProvider}\0${settings.defaultModel}`);
		if (replacement && replacement !== settings.defaultModel) {
			next.defaultModel = replacement;
			changed = true;
		}
	}

	if (Array.isArray(settings.enabledModels)) {
		const updated: unknown[] = [];
		const seen = new Set<string>();
		let listChanged = false;
		for (const entry of settings.enabledModels) {
			if (typeof entry !== "string") {
				updated.push(entry);
				continue;
			}
			const mapped = byQualified.get(entry) ?? entry;
			if (mapped !== entry) listChanged = true;
			if (!seen.has(mapped)) {
				seen.add(mapped);
				updated.push(mapped);
			} else {
				listChanged = true;
			}
		}
		if (listChanged) {
			next.enabledModels = updated;
			changed = true;
		}
	}

	if (settings.modelThinkingLevels && typeof settings.modelThinkingLevels === "object" && !Array.isArray(settings.modelThinkingLevels)) {
		const levels = settings.modelThinkingLevels as Record<string, unknown>;
		const updated: Record<string, unknown> = {};
		let levelsChanged = false;
		for (const [key, value] of Object.entries(levels)) {
			const mapped = byQualified.get(key) ?? key;
			if (mapped !== key) {
				levelsChanged = true;
				if (!(mapped in levels) && !(mapped in updated)) updated[mapped] = value;
			} else {
				updated[key] = value;
			}
		}
		if (levelsChanged) {
			next.modelThinkingLevels = updated;
			changed = true;
		}
	}

	return { changed, next };
}
