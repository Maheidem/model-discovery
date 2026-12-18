import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadBundledFamilies } from "../extensions/family-store.ts";
import { resolveModel } from "../extensions/model-plan.ts";
import {
	isRedundantBundledProfileSet,
	migrateProviderToV3,
	migrateProvidersToV3,
	PROFILE_SCHEMA_VERSION,
	rewriteSettingsAdaptiveRefs,
} from "../extensions/profile-migration.ts";
import { extractModelConfig } from "../extensions/providers.ts";
import { persistV3Migration, type DiscoveredProvider } from "../extensions/storage.ts";

const registry = loadBundledFamilies();

function bundledDefaultsFor(provider: DiscoveredProvider, raw: Record<string, unknown>, serverType = "oMLX") {
	const resolved = resolveModel(provider, extractModelConfig(raw), registry, serverType);
	assert.ok(resolved.defaults, `expected bundled defaults for ${String(raw.id)}`);
	return resolved.defaults;
}

test("migrateProviderToV3 removes redundant bundled defaults + @adaptive and is idempotent", () => {
	const raw = { id: "qwen4-35b-a3b" };
	const provider: DiscoveredProvider = {
		name: "local-mac",
		baseUrl: "http://localhost:8123",
		serverType: "oMLX",
		cachedModels: [raw],
	};
	const defaults = bundledDefaultsFor(provider, raw, "oMLX");
	provider.modelProfiles = { "qwen4-35b-a3b": structuredClone(defaults.presets) };
	provider.modelProfileRouting = { "qwen4-35b-a3b": structuredClone(defaults.routing) };
	provider.modelProfileFamily = { "qwen4-35b-a3b": "qwen4" };

	const first = migrateProviderToV3(provider, registry);
	assert.equal(first.changed, true);
	assert.equal(first.removedData, true);
	assert.deepEqual(first.migratedAliases, [
		{ providerName: "local-mac", modelId: "qwen4-35b-a3b", aliasSlug: "adaptive", reason: "redundant-defaults" },
	]);
	assert.equal(provider.profileSchemaVersion, PROFILE_SCHEMA_VERSION);
	assert.equal(provider.modelProfiles, undefined);
	assert.equal(provider.modelProfileRouting, undefined);
	assert.equal(provider.modelProfileFamily, undefined);

	// Second run is a no-op.
	const second = migrateProviderToV3(provider, registry);
	assert.equal(second.changed, false);
	assert.equal(second.removedData, false);
});

test("migrateProviderToV3 treats pre-0.15 omitted preserve_thinking as matching bundled true, but keeps explicit false", () => {
	const raw = { id: "basalt-qwen4" };
	const provider: DiscoveredProvider = {
		name: "Desktop",
		baseUrl: "http://192.168.31.222",
		serverType: "Basalt",
		cachedModels: [raw],
	};
	const defaults = bundledDefaultsFor(provider, raw, "Basalt");

	// Pre-0.15 copy without preserve_thinking key → redundant, cleaned.
	const pre015Presets = defaults.presets.map((p) => {
		const copy = structuredClone(p);
		if (copy.chatTemplateKwargs) delete copy.chatTemplateKwargs.preserve_thinking;
		return copy;
	});
	assert.equal(isRedundantBundledProfileSet(pre015Presets, defaults.routing, defaults), true);

	// Explicit preserve_thinking: false → user customization, preserved.
	const customPreservePresets = defaults.presets.map((p) => {
		const copy = structuredClone(p);
		if (copy.chatTemplateKwargs?.enable_thinking === true) {
			copy.chatTemplateKwargs.preserve_thinking = false;
		}
		return copy;
	});
	assert.equal(isRedundantBundledProfileSet(customPreservePresets, defaults.routing, defaults), false);
});

test("migrateProviderToV3 preserves customized presets, fixed aliases, custom alias slugs, and defaults-off models", () => {
	const rawCustom = { id: "qwen3.8-27b" };
	const rawFixed = { id: "qwen4-35b-a3b" };
	const rawSlug = { id: "inkling-2-mini" };
	const provider: DiscoveredProvider = {
		name: "Desktop",
		baseUrl: "http://192.168.31.222",
		serverType: "llama.cpp",
		cachedModels: [rawCustom, rawFixed, rawSlug],
	};

	const dCustom = bundledDefaultsFor(provider, rawCustom, "llama.cpp");
	const editedPresets = structuredClone(dCustom.presets);
	editedPresets[0].sampling = { ...editedPresets[0].sampling, temperature: 0.42 };

	const dFixed = bundledDefaultsFor(provider, rawFixed, "llama.cpp");
	const fixedPresets = structuredClone(dFixed.presets);
	delete fixedPresets[0].exposeAsModel; // omitted === true (exposed fixed alias)

	const dSlug = bundledDefaultsFor(provider, rawSlug, "llama.cpp");
	const customRouting = { ...structuredClone(dSlug.routing), aliasSlug: "my-smart" };

	provider.modelProfiles = {
		"qwen3.8-27b": editedPresets,
		"qwen4-35b-a3b": fixedPresets,
		"inkling-2-mini": structuredClone(dSlug.presets),
	};
	provider.modelProfileRouting = {
		"qwen3.8-27b": structuredClone(dCustom.routing),
		"qwen4-35b-a3b": structuredClone(dFixed.routing),
		"inkling-2-mini": customRouting,
	};

	const result = migrateProviderToV3(provider, registry);
	assert.equal(result.changed, true);
	assert.equal(result.removedData, false);
	assert.equal(result.migratedAliases.length, 0);
	assert.equal(provider.profileSchemaVersion, PROFILE_SCHEMA_VERSION);
	assert.deepEqual(Object.keys(provider.modelProfiles ?? {}).sort(), ["inkling-2-mini", "qwen3.8-27b", "qwen4-35b-a3b"]);
	assert.deepEqual(Object.keys(provider.modelProfileRouting ?? {}).sort(), ["inkling-2-mini", "qwen3.8-27b", "qwen4-35b-a3b"]);
});

test("migrateProviderToV3 prunes orphaned models and defers unscanned providers without cachedModels", () => {
	const raw = { id: "qwen4-35b-a3b" };
	const scanned: DiscoveredProvider = {
		name: "local-mac",
		baseUrl: "http://localhost:8123",
		serverType: "oMLX",
		cachedModels: [raw],
		modelProfiles: {
			"Ghost-Model": [{ slug: "fast", exposeAsModel: false, sampling: { temperature: 0.7 } }],
		},
		modelProfileRouting: {
			"Ghost-Model": {
				enabled: true,
				aliasSlug: "adaptive",
				levels: { off: "fast", minimal: "fast", low: "fast", medium: "fast", high: "fast", xhigh: "fast", max: "fast" },
			},
		},
		modelProfileFamily: { "Ghost-Model": "qwen3.5" },
	};
	const unscanned: DiscoveredProvider = {
		name: "not-scanned-yet",
		baseUrl: "http://127.0.0.1:9999",
		modelProfiles: {
			"qwen4-35b-a3b": [{ slug: "fast", exposeAsModel: false, sampling: { temperature: 0.7 } }],
		},
	};

	const result = migrateProvidersToV3([scanned, unscanned], registry);
	assert.equal(result.changed, true);
	assert.equal(result.removedData, true);
	assert.deepEqual(result.prunedOrphans, [
		{ providerName: "local-mac", modelId: "Ghost-Model", aliasSlug: "adaptive", reason: "orphan" },
	]);
	assert.equal(scanned.modelProfiles, undefined);
	assert.equal(scanned.modelProfileRouting, undefined);
	assert.equal(scanned.modelProfileFamily, undefined);
	assert.equal(scanned.profileSchemaVersion, PROFILE_SCHEMA_VERSION);

	// Unscanned provider untouched and still < v3.
	assert.equal(unscanned.profileSchemaVersion, undefined);
	assert.ok(unscanned.modelProfiles?.["qwen4-35b-a3b"]);
});

test("rewriteSettingsAdaptiveRefs updates defaultModel, deduplicates enabledModels, and remaps modelThinkingLevels", () => {
	const settings = {
		defaultProvider: "local-mac",
		defaultModel: "qwen4-35b-a3b@adaptive",
		enabledModels: [
			"local-mac/qwen4-35b-a3b@adaptive",
			"local-mac/qwen4-35b-a3b",
			"mac-m3/main@adaptive",
			"Desktop/qwen3.8-27b@adaptive",
		],
		modelThinkingLevels: {
			"local-mac/qwen4-35b-a3b@adaptive": "high",
			"mac-m3/main@adaptive": "medium",
			"mac-m3/main": "low",
		},
	};
	const { changed, next } = rewriteSettingsAdaptiveRefs(settings, [
		{ providerName: "local-mac", modelId: "qwen4-35b-a3b", aliasSlug: "adaptive", reason: "redundant-defaults" },
		{ providerName: "mac-m3", modelId: "main", aliasSlug: "adaptive", reason: "redundant-defaults" },
		{ providerName: "local-mac", modelId: "Ghost", aliasSlug: "adaptive", reason: "orphan" },
	]);

	assert.equal(changed, true);
	assert.equal(next.defaultModel, "qwen4-35b-a3b");
	assert.deepEqual(next.enabledModels, [
		"local-mac/qwen4-35b-a3b",
		"mac-m3/main",
		"Desktop/qwen3.8-27b@adaptive",
	]);
	// Existing base entry in modelThinkingLevels is kept; migrated one is moved when base didn't exist.
	assert.deepEqual(next.modelThinkingLevels, {
		"local-mac/qwen4-35b-a3b": "high",
		"mac-m3/main": "low",
	});
});

test("persistV3Migration creates 0600 backups and atomically writes both model-discovery.json and settings.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "md-v3-mig-"));
	try {
		const storagePath = join(dir, "model-discovery.json");
		const settingsPath = join(dir, "settings.json");
		const raw = { id: "qwen4-35b-a3b" };
		const provider: DiscoveredProvider = {
			name: "local-mac",
			baseUrl: "http://localhost:8123",
			serverType: "oMLX",
			cachedModels: [raw],
		};
		const defaults = bundledDefaultsFor(provider, raw, "oMLX");
		provider.modelProfiles = { "qwen4-35b-a3b": structuredClone(defaults.presets) };
		provider.modelProfileRouting = { "qwen4-35b-a3b": structuredClone(defaults.routing) };
		const providers = [provider];

		writeFileSync(storagePath, JSON.stringify(providers, null, 2) + "\n", { mode: 0o600 });
		writeFileSync(
			settingsPath,
			JSON.stringify(
				{
					defaultProvider: "local-mac",
					defaultModel: "qwen4-35b-a3b@adaptive",
					enabledModels: ["local-mac/qwen4-35b-a3b@adaptive"],
				},
				null,
				2,
			) + "\n",
		);

		const result = migrateProvidersToV3(providers, registry);
		const persisted = persistV3Migration(providers, result, {
			storagePath,
			settingsPath,
			timestamp: "2026-12-18T12-00-00-000Z",
		});

		assert.equal(persisted.backupPath, `${storagePath}.bak-2026-12-18T12-00-00-000Z`);
		assert.equal(persisted.settingsBackupPath, `${settingsPath}.bak-2026-12-18T12-00-00-000Z`);
		assert.equal(persisted.settingsUpdated, true);
		assert.equal(existsSync(persisted.backupPath!), true);
		assert.equal(existsSync(persisted.settingsBackupPath!), true);
		assert.equal(statSync(persisted.backupPath!).mode & 0o777, 0o600);
		assert.equal(statSync(storagePath).mode & 0o777, 0o600);

		const savedProviders = JSON.parse(readFileSync(storagePath, "utf8")) as DiscoveredProvider[];
		assert.equal(savedProviders[0].profileSchemaVersion, PROFILE_SCHEMA_VERSION);
		assert.equal(savedProviders[0].modelProfiles, undefined);

		const savedSettings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
		assert.equal(savedSettings.defaultModel, "qwen4-35b-a3b");
		assert.deepEqual(savedSettings.enabledModels, ["local-mac/qwen4-35b-a3b"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
