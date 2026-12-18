import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import {
	migrateLegacyProfileRouting,
	validateModelProfile,
	type ModelProfile,
	type ModelProfileRouting,
} from "./profiles.ts";
import { CONFIG_PATH } from "./config.ts";
import { rewriteSettingsAdaptiveRefs, type V3MigrationResult } from "./profile-migration.ts";
import { redactSecret, restoreEnrichment, type EnrichmentResult, type ScanBlock } from "./providers.ts";

export interface ModelOverride {
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: string[];
	/** A family id, or `"none"`. Not set = find the family from the model name. */
	family?: string;
	/** `false` = the base model does not send the recommended defaults. */
	familyDefaults?: boolean;
	/** `true` = do not register the model. `false` = register a model that is not a chat model. */
	hidden?: boolean;
}

export interface DiscoveredProvider {
	name: string;
	baseUrl: string;
	apiKey?: string;
	serverType?: string;
	defaultContextWindow?: number;
	defaultMaxTokens?: number;
	modelOverrides?: Record<string, ModelOverride>;
	modelProfiles?: Record<string, ModelProfile[]>;
	modelProfileRouting?: Record<string, ModelProfileRouting>;
	/**
	 * The family id the stored presets and routing of a model were built for
	 * (provenance). A model whose resolved family differs from its stamp is
	 * rewritten from the current family defaults at the next registration.
	 * Not set = legacy data, validated but not stamped until a rewrite or a
	 * registration sees it valid. Keyed by the base model id.
	 */
	modelProfileFamily?: Record<string, string>;
	profileSchemaVersion?: number;
	cachedModels?: Record<string, unknown>[];
	compat?: Record<string, unknown>;
	/**
	 * Inline $defs/$ref in outgoing tool schemas for this endpoint (default: true for
	 * local/self-hosted endpoints, where llama.cpp-style grammar converters reject any
	 * $ref that is not resolvable at the document root). Set false to send verbatim.
	 */
	repairToolSchemas?: boolean;
	/** Last successful live catalogue refresh (legacy name retained in storage). */
	lastScanned?: number;
	lastScanAttempt?: number;
	lastScanError?: string;
	/**
	 * Why the last background scan did not run. It is a state, not an error.
	 * `engine-not-running` = the source is a llama-swap member that does not
	 * run, and a scan would start it. `engine-state-unknown` = llama-swap did
	 * not say which member runs. A scan result removes the field.
	 */
	lastScanSkipped?: ScanBlock;
}

export interface StorageDiagnostic {
	kind: "warning";
	message: string;
	preservedPath?: string;
}

/** The config file. It is the same path as `CONFIG_PATH` of `config.ts`. */
export const STORAGE_PATH = CONFIG_PATH;

/** Home-relative form of STORAGE_PATH for UI display (`~/.pi/...`). */
export const STORAGE_PATH_DISPLAY = STORAGE_PATH.startsWith(os.homedir())
	? `~${STORAGE_PATH.slice(os.homedir().length)}`
	: STORAGE_PATH;
let latestStorageDiagnostic: StorageDiagnostic | undefined;

export function getStorageDiagnostic(): StorageDiagnostic | undefined {
	return latestStorageDiagnostic;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function corruptBackupPath(): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const base = `${STORAGE_PATH}.corrupt-${stamp}`;
	let candidate = base;
	let suffix = 1;
	while (existsSync(candidate)) candidate = `${base}-${suffix++}`;
	return candidate;
}

function preserveCorruptStorage(error: unknown): void {
	const backupPath = corruptBackupPath();
	try {
		renameSync(STORAGE_PATH, backupPath);
		latestStorageDiagnostic = {
			kind: "warning",
			message: `Invalid configuration was preserved as ${backupPath}.`,
			preservedPath: backupPath,
		};
	} catch (backupError) {
		latestStorageDiagnostic = {
			kind: "warning",
			message: `Configuration could not be read (${errorMessage(error)}) or preserved (${errorMessage(backupError)}).`,
		};
	}
}

export function writeProvidersAtomic(providers: DiscoveredProvider[]): void {
	mkdirSync(dirname(STORAGE_PATH), { recursive: true, mode: 0o700 });
	const tempPath = `${STORAGE_PATH}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tempPath, JSON.stringify(providers, null, 2), { encoding: "utf-8", mode: 0o600 });
		renameSync(tempPath, STORAGE_PATH);
	} catch (error) {
		try {
			if (existsSync(tempPath)) unlinkSync(tempPath);
		} catch {
			/* best-effort cleanup */
		}
		throw error;
	}
}

export function loadProviders(): DiscoveredProvider[] {
	if (!existsSync(STORAGE_PATH)) return [];
	let raw: string;
	try {
		raw = readFileSync(STORAGE_PATH, "utf-8");
	} catch (error) {
		latestStorageDiagnostic = {
			kind: "warning",
			message: `Configuration could not be read: ${errorMessage(error)}`,
		};
		return [];
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) throw new Error("Expected the top-level value to be an array of providers.");
		if (!parsed.every((provider) =>
			provider !== null &&
			typeof provider === "object" &&
			typeof (provider as { name?: unknown }).name === "string" &&
			typeof (provider as { baseUrl?: unknown }).baseUrl === "string"
		)) {
			throw new Error("Every provider requires string name and baseUrl fields.");
		}
	} catch (error) {
		preserveCorruptStorage(error);
		return [];
	}

	const providers = parsed as DiscoveredProvider[];
	let migrated = false;
	for (const provider of providers) {
		if (!provider || typeof provider !== "object") continue;
		if ((provider.profileSchemaVersion ?? 0) >= 2) continue;
		for (const [modelId, rawProfiles] of Object.entries(provider.modelProfiles ?? {})) {
			if (!Array.isArray(rawProfiles)) continue;
			const result = migrateLegacyProfileRouting(rawProfiles, provider.modelProfileRouting?.[modelId]);
			if (!result.changed || !result.routing) continue;
			provider.modelProfiles = { ...provider.modelProfiles, [modelId]: result.profiles };
			provider.modelProfileRouting = { ...provider.modelProfileRouting, [modelId]: result.routing };
			migrated = true;
		}
		provider.profileSchemaVersion = 2;
		migrated = true;
	}
	if (migrated) writeProvidersAtomic(providers);
	return providers;
}

export function saveProviders(providers: DiscoveredProvider[]): void {
	writeProvidersAtomic(providers);
}

export function upsertProvider(provider: DiscoveredProvider): void {
	const all = loadProviders();
	const index = all.findIndex((candidate) => candidate.name === provider.name);
	if (index >= 0) all[index] = provider;
	else all.push(provider);
	saveProviders(all);
}

export function deleteProvider(name: string): void {
	saveProviders(loadProviders().filter((provider) => provider.name !== name));
}

export function renameProvider(oldName: string, newName: string): boolean {
	const all = loadProviders();
	const index = all.findIndex((provider) => provider.name === oldName);
	if (index < 0 || all.some((provider) => provider.name === newName)) return false;
	all[index].name = newName;
	saveProviders(all);
	return true;
}

export function persistProviderScanState(provider: DiscoveredProvider): void {
	try {
		const providers = loadProviders();
		const stored = providers.find(
			(candidate) => candidate.name === provider.name && candidate.baseUrl === provider.baseUrl,
		);
		if (!stored) return;
		stored.serverType = provider.serverType;
		stored.cachedModels = provider.cachedModels;
		stored.lastScanned = provider.lastScanned;
		stored.lastScanAttempt = provider.lastScanAttempt;
		stored.lastScanError = provider.lastScanError;
		stored.lastScanSkipped = provider.lastScanSkipped;
		saveProviders(providers);
	} catch (error) {
		// Runtime registration must not fail merely because scan metadata could not be persisted.
		console.error(`[model-discovery] ${provider.name}: could not persist catalogue state (${errorMessage(error)}).`);
	}
}

export function recordSuccessfulScan(
	provider: DiscoveredProvider,
	models: Record<string, unknown>[],
	serverType: string,
	persist = true,
	enrichment: EnrichmentResult = "ok",
): void {
	const now = Date.now();
	// A native call failed: keep the server values of the earlier scan for each model with the same id.
	if (enrichment === "failed") restoreEnrichment(models, provider.cachedModels);
	provider.serverType = serverType;
	provider.cachedModels = models;
	provider.lastScanned = now;
	provider.lastScanAttempt = now;
	provider.lastScanError = undefined;
	provider.lastScanSkipped = undefined;
	if (persist) persistProviderScanState(provider);
}

export function recordFailedScan(provider: DiscoveredProvider, error: unknown, persist = true): void {
	provider.lastScanAttempt = Date.now();
	provider.lastScanError = redactSecret(errorMessage(error), provider.apiKey);
	provider.lastScanSkipped = undefined;
	if (persist) persistProviderScanState(provider);
}

/**
 * The background scan did not run: the engine of the source does not run, or
 * its state is not known. The cache and the time of the last scan do not
 * change. The file is written only when the state is new.
 */
export function recordSkippedScan(provider: DiscoveredProvider, reason: ScanBlock, persist = true): void {
	if (provider.lastScanSkipped === reason && provider.lastScanError === undefined) return;
	provider.lastScanSkipped = reason;
	provider.lastScanError = undefined;
	if (persist) persistProviderScanState(provider);
}

export function getModelProfiles(provider: DiscoveredProvider, modelId: string): ModelProfile[] {
	const profiles: unknown = provider.modelProfiles?.[modelId];
	if (!Array.isArray(profiles)) return [];
	return profiles.filter((profile): profile is ModelProfile => validateModelProfile(profile) === null);
}

/** The stored preset list as it is in the file. Entries that fail validation stay in it. */
function rawModelProfiles(provider: DiscoveredProvider, modelId: string): unknown[] {
	const profiles: unknown = provider.modelProfiles?.[modelId];
	return Array.isArray(profiles) ? [...profiles] : [];
}

function rawProfileSlug(profile: unknown): string | undefined {
	const slug = (profile as { slug?: unknown } | null)?.slug;
	return typeof slug === "string" ? slug : undefined;
}

export interface InvalidModelProfile {
	modelId: string;
	slug: string;
	error: string;
}

/** Stored presets that fail validation. They are not registered, and a save does not delete them. */
export function getInvalidModelProfiles(provider: DiscoveredProvider): InvalidModelProfile[] {
	const invalid: InvalidModelProfile[] = [];
	for (const [modelId, profiles] of Object.entries(provider.modelProfiles ?? {})) {
		if (!Array.isArray(profiles)) continue;
		for (const profile of profiles as unknown[]) {
			const error = validateModelProfile(profile);
			if (error) invalid.push({ modelId, slug: rawProfileSlug(profile) ?? "(no name)", error });
		}
	}
	return invalid;
}

export function saveModelProfile(
	provider: DiscoveredProvider,
	modelId: string,
	profile: ModelProfile,
	previousSlug?: string,
): void {
	const next = rawModelProfiles(provider, modelId);
	const index = previousSlug === undefined ? -1 : next.findIndex((item) => rawProfileSlug(item) === previousSlug);
	if (index >= 0) next[index] = profile;
	else next.push(profile);
	provider.modelProfiles = { ...provider.modelProfiles, [modelId]: next as ModelProfile[] };
}

export function deleteModelProfile(provider: DiscoveredProvider, modelId: string, slug: string): void {
	const nextProfiles = rawModelProfiles(provider, modelId).filter((profile) => rawProfileSlug(profile) !== slug);
	const modelProfiles = { ...provider.modelProfiles };
	if (nextProfiles.length > 0) modelProfiles[modelId] = nextProfiles as ModelProfile[];
	else delete modelProfiles[modelId];
	provider.modelProfiles = Object.keys(modelProfiles).length > 0 ? modelProfiles : undefined;
}

export function getModelProfileRouting(
	provider: DiscoveredProvider,
	modelId: string,
): ModelProfileRouting | undefined {
	return provider.modelProfileRouting?.[modelId];
}

export function saveModelProfileRouting(
	provider: DiscoveredProvider,
	modelId: string,
	routing: ModelProfileRouting,
): void {
	provider.modelProfileRouting = { ...provider.modelProfileRouting, [modelId]: routing };
}

export function deleteModelProfileRouting(provider: DiscoveredProvider, modelId: string): void {
	const routing = { ...provider.modelProfileRouting };
	delete routing[modelId];
	provider.modelProfileRouting = Object.keys(routing).length > 0 ? routing : undefined;
}

/** One model's stored set after an automatic rewrite (or a provenance stamp). */
export interface ProfileRewriteChange {
	modelId: string;
	family: string;
	profiles?: ModelProfile[];
	routing?: ModelProfileRouting;
	/** `true` = a rewrite removed the routing (no family to rebuild it). */
	removedRouting?: boolean;
	/** `true` = only the provenance stamp is written, the stored set does not change. */
	provenanceOnly?: boolean;
}

/**
 * Persist automatic rewrites of stored presets. The file is read again before
 * the write, so a concurrent save of another source is not lost (the startup
 * scans run at the same time). A model whose stored set became empty loses
 * its keys, like a manual delete.
 */
export function persistProfileRewrites(providerName: string, changes: ProfileRewriteChange[]): void {
	if (changes.length === 0) return;
	try {
		const providers = loadProviders();
		const stored = providers.find((candidate) => candidate.name === providerName);
		if (!stored) return;
		for (const change of changes) {
			if (change.profiles !== undefined) {
				const modelProfiles = { ...stored.modelProfiles };
				if (change.profiles.length > 0) modelProfiles[change.modelId] = change.profiles;
				else delete modelProfiles[change.modelId];
				stored.modelProfiles = Object.keys(modelProfiles).length > 0 ? modelProfiles : undefined;
			}
			if (change.routing !== undefined || change.removedRouting) {
				const routing = { ...stored.modelProfileRouting };
				if (change.routing !== undefined) routing[change.modelId] = change.routing;
				else delete routing[change.modelId];
				stored.modelProfileRouting = Object.keys(routing).length > 0 ? routing : undefined;
			}
			const family = { ...stored.modelProfileFamily };
			family[change.modelId] = change.family;
			stored.modelProfileFamily = family;
		}
		saveProviders(providers);
	} catch (error) {
		console.error(`[model-discovery] ${providerName}: could not persist the preset rewrite (${errorMessage(error)}).`);
	}
}

export interface PersistedV3Migration {
	backupPath?: string;
	settingsUpdated: boolean;
	settingsBackupPath?: string;
}

/**
 * Persist a v2 → v3 migration result:
 *   1. Saves a timestamped `0600` backup of `model-discovery.json` whenever
 *      redundant presets/routing or orphans were removed.
 *   2. Atomically writes the migrated providers list.
 *   3. Rewrites matching `@adaptive` references in Pi's `settings.json`
 *      (`defaultModel`, `enabledModels`, `modelThinkingLevels`) to the base
 *      model id, backing up `settings.json` first.
 * Never throws.
 */
export function persistV3Migration(
	providers: DiscoveredProvider[],
	result: V3MigrationResult,
	options: { storagePath?: string; settingsPath?: string; timestamp?: string } = {},
): PersistedV3Migration {
	const out: PersistedV3Migration = { settingsUpdated: false };
	if (!result.changed) return out;
	const storagePath = options.storagePath ?? STORAGE_PATH;
	const settingsPath = options.settingsPath ?? join(dirname(storagePath), "settings.json");
	const stamp = options.timestamp ?? new Date().toISOString().replace(/[:.]/g, "-");

	try {
		if (result.removedData && existsSync(storagePath)) {
			const backupPath = `${storagePath}.bak-${stamp}`;
			writeFileSync(backupPath, readFileSync(storagePath), { mode: 0o600 });
			out.backupPath = backupPath;
		}
		if (storagePath === STORAGE_PATH) {
			writeProvidersAtomic(providers);
		} else {
			mkdirSync(dirname(storagePath), { recursive: true });
			const tmp = `${storagePath}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmp, JSON.stringify(providers, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, storagePath);
		}
	} catch (error) {
		console.error(`[model-discovery] could not persist v2->v3 migration (${errorMessage(error)}).`);
		return out;
	}

	if (result.migratedAliases.length > 0 && existsSync(settingsPath)) {
		try {
			const originalRaw = readFileSync(settingsPath, "utf8");
			const parsed = JSON.parse(originalRaw) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rewritten = rewriteSettingsAdaptiveRefs(parsed as Record<string, unknown>, result.migratedAliases);
				if (rewritten.changed) {
					const settingsBackupPath = `${settingsPath}.bak-${stamp}`;
					writeFileSync(settingsBackupPath, originalRaw, { encoding: "utf8", mode: 0o600 });
					out.settingsBackupPath = settingsBackupPath;
					const tmp = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
					writeFileSync(tmp, JSON.stringify(rewritten.next, null, 2) + "\n", "utf8");
					renameSync(tmp, settingsPath);
					out.settingsUpdated = true;
				}
			}
		} catch (error) {
			console.error(`[model-discovery] could not update settings.json during v2->v3 migration (${errorMessage(error)}).`);
		}
	}

	return out;
}
