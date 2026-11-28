import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import {
	STORAGE_PATH,
	deleteModelProfile,
	getInvalidModelProfiles,
	getModelProfiles,
	getStorageDiagnostic,
	loadProviders,
	recordSkippedScan,
	recordFailedScan,
	recordSuccessfulScan,
	saveModelProfile,
	saveProviders,
	type DiscoveredProvider,
} from "../extensions/storage.ts";

test("storage writes atomically with owner-only permissions", { concurrency: false }, () => {
	assert.deepEqual(loadProviders(), []);
	saveProviders([{ name: "private", baseUrl: "http://localhost:8080", apiKey: "stored-secret" }]);
	assert.equal(existsSync(STORAGE_PATH), true);
	assert.equal(statSync(STORAGE_PATH).mode & 0o777, 0o600);
	assert.equal(statSync(dirname(STORAGE_PATH)).mode & 0o077, 0);
	assert.equal(loadProviders()[0]?.name, "private");
	assert.deepEqual(readdirSync(dirname(STORAGE_PATH)).filter((name) => name.endsWith(".tmp")), []);
});

test("corrupt configuration is preserved instead of silently overwritten", { concurrency: false }, () => {
	mkdirSync(dirname(STORAGE_PATH), { recursive: true });
	writeFileSync(STORAGE_PATH, "{ definitely not json", { mode: 0o600 });
	assert.deepEqual(loadProviders(), []);
	const diagnostic = getStorageDiagnostic();
	assert.ok(diagnostic?.preservedPath);
	assert.equal(existsSync(STORAGE_PATH), false);
	assert.equal(existsSync(diagnostic.preservedPath), true);
	assert.match(diagnostic.message, /preserved/);
});

test("invalid provider shapes are preserved as corrupt evidence", { concurrency: false }, () => {
	writeFileSync(STORAGE_PATH, JSON.stringify([{ name: 42, baseUrl: "http://localhost" }]), { mode: 0o600 });
	assert.deepEqual(loadProviders(), []);
	const diagnostic = getStorageDiagnostic();
	assert.ok(diagnostic?.preservedPath);
	assert.equal(existsSync(diagnostic.preservedPath), true);
});

test("a save keeps a stored preset that fails validation, and the doctor data lists it", { concurrency: false }, () => {
	const provider: DiscoveredProvider = {
		name: "keep",
		baseUrl: "http://localhost:8080",
		modelProfiles: {
			m: [
				{ slug: "good", sampling: { temperature: 0.7 } },
				{ slug: "future", chatTemplateKwargs: { unknown_key: true } } as never,
			],
		},
	};
	assert.deepEqual(getModelProfiles(provider, "m").map((profile) => profile.slug), ["good"]);
	saveModelProfile(provider, "m", { slug: "good", sampling: { temperature: 0.9 } }, "good");
	saveModelProfile(provider, "m", { slug: "new", sampling: { topK: 20 } });
	assert.deepEqual(provider.modelProfiles?.m.map((profile) => profile.slug), ["good", "future", "new"]);
	assert.equal(provider.modelProfiles?.m[0].sampling?.temperature, 0.9);
	const invalid = getInvalidModelProfiles(provider);
	assert.equal(invalid.length, 1);
	assert.equal(invalid[0].modelId, "m");
	assert.equal(invalid[0].slug, "future");
	deleteModelProfile(provider, "m", "good");
	assert.deepEqual(provider.modelProfiles?.m.map((profile) => profile.slug), ["future", "new"]);
});

test("a scan whose native calls failed keeps the earlier server values of each model", { concurrency: false }, () => {
	const provider: DiscoveredProvider = {
		name: "ollama",
		baseUrl: "http://localhost:11434",
		serverType: "Ollama",
		cachedModels: [
			{ id: "kept:latest", __md: { contextWindow: 32768, contextWindowFrom: "loaded", maxContextWindow: 262144, loaded: true, vision: false } },
			{ id: "gone:latest", __md: { maxContextWindow: 8192 } },
		],
	};
	saveProviders([provider]);
	recordSuccessfulScan(provider, [{ id: "kept:latest" }, { id: "new:latest" }], "Ollama", true, "failed");
	const expected = [
		// The earlier load state is not copied. The context is now the value of the last load.
		{ id: "kept:latest", __md: { contextWindow: 32768, contextWindowFrom: "last-seen", maxContextWindow: 262144, vision: false } },
		{ id: "new:latest" },
	];
	assert.deepEqual(provider.cachedModels, expected);
	assert.deepEqual(loadProviders()[0]?.cachedModels, expected);

	// With the result "ok" or "none" the new catalogue replaces the cache as it is.
	recordSuccessfulScan(provider, [{ id: "kept:latest" }], "Ollama", false, "ok");
	assert.deepEqual(provider.cachedModels, [{ id: "kept:latest" }]);
	recordSuccessfulScan(provider, [{ id: "kept:latest", __md: { maxContextWindow: 1 } }], "Ollama", false);
	recordSuccessfulScan(provider, [{ id: "kept:latest" }], "Ollama", false, "none");
	assert.deepEqual(provider.cachedModels, [{ id: "kept:latest" }]);
	saveProviders([]);
});

test("engine not running is a stored state that a scan result removes", { concurrency: false }, () => {
	const provider: DiscoveredProvider = {
		name: "member",
		baseUrl: "http://localhost:8080/upstream/ollama",
		cachedModels: [{ id: "m" }],
		lastScanned: 5,
		lastScanAttempt: 6,
		lastScanError: "old error",
	};
	saveProviders([provider]);
	recordSkippedScan(provider, "engine-not-running");
	const stored = loadProviders()[0];
	assert.equal(stored?.lastScanSkipped, "engine-not-running");
	// It is not an error, and the cache and the scan times do not change.
	assert.equal(stored?.lastScanError, undefined);
	assert.deepEqual([stored?.lastScanned, stored?.lastScanAttempt, stored?.cachedModels], [5, 6, [{ id: "m" }]]);

	recordFailedScan(provider, new Error("refused"));
	assert.equal(loadProviders()[0]?.lastScanSkipped, undefined);
	recordSkippedScan(provider, "engine-not-running");
	recordSuccessfulScan(provider, [{ id: "m" }], "Ollama");
	assert.equal(loadProviders()[0]?.lastScanSkipped, undefined);
	// llama-swap did not say which member runs: a different state, also not an error.
	recordSkippedScan(provider, "engine-state-unknown");
	assert.equal(loadProviders()[0]?.lastScanSkipped, "engine-state-unknown");
	assert.equal(loadProviders()[0]?.lastScanError, undefined);
	saveProviders([]);
});
