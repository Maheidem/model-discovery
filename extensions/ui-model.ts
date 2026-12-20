import type { SelectItem } from "@earendil-works/pi-tui";
import type { FamilyRegistry } from "./families.ts";
import { loadBundledFamilies } from "./family-store.ts";
import { agentContextWarning, contextLimitWarning, isModelHidden, resolveModel } from "./model-plan.ts";
import { extractModelConfig, redactSecret, type DoctorCacheTelemetry, type ModelConfig } from "./providers.ts";
import { STORAGE_PATH, getInvalidModelProfiles, getStorageDiagnostic, type DiscoveredProvider } from "./storage.ts";

/**
 * `standby` = the engine of the source does not run; the cached catalogue is in use.
 * `unknown` = llama-swap did not say which engine runs; no scan was made.
 */
export type SourceAvailability = "ready" | "degraded" | "unavailable" | "unscanned" | "standby" | "unknown";

/** The words for an availability value. */
export function availabilityLabel(availability: SourceAvailability): string {
	if (availability === "standby") return "engine not running";
	return availability === "unknown" ? "engine state unknown" : availability;
}

export interface DiscoverySummary {
	sourceCount: number;
	modelCount: number;
	readyCount: number;
	degradedCount: number;
	unavailableCount: number;
	unscannedCount: number;
	standbyCount: number;
	unknownCount: number;
}

export function homeRelativePath(path: string, home = process.env.HOME): string {
	if (!home) return path;
	return path === home ? "~" : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

export function sourceAvailability(provider: DiscoveredProvider): SourceAvailability {
	if (provider.lastScanSkipped === "engine-not-running") return "standby";
	if (provider.lastScanSkipped === "engine-state-unknown") return "unknown";
	if (provider.lastScanError) return provider.cachedModels?.length ? "degraded" : "unavailable";
	if (provider.lastScanned) return "ready";
	return "unscanned";
}

export function summarizeSources(providers: readonly DiscoveredProvider[]): DiscoverySummary {
	const summary: DiscoverySummary = {
		sourceCount: providers.length,
		modelCount: 0,
		readyCount: 0,
		degradedCount: 0,
		unavailableCount: 0,
		unscannedCount: 0,
		standbyCount: 0,
		unknownCount: 0,
	};
	for (const provider of providers) {
		summary.modelCount += provider.cachedModels?.length ?? 0;
		summary[`${sourceAvailability(provider)}Count`]++;
	}
	return summary;
}

export function buildHomeSummary(providers: readonly DiscoveredProvider[]): string[] {
	const summary = summarizeSources(providers);
	if (!summary.sourceCount) {
		return ["No sources configured", "Add a source to discover models from a local OpenAI-compatible endpoint."];
	}
	const health: string[] = [];
	if (summary.readyCount) health.push(`${summary.readyCount} ready`);
	if (summary.degradedCount) health.push(`${summary.degradedCount} cached`);
	if (summary.unavailableCount) health.push(`${summary.unavailableCount} unavailable`);
	if (summary.unscannedCount) health.push(`${summary.unscannedCount} not scanned`);
	if (summary.standbyCount) health.push(`${summary.standbyCount} engine not running`);
	if (summary.unknownCount) health.push(`${summary.unknownCount} engine state unknown`);
	return [
		`${summary.sourceCount} source${summary.sourceCount === 1 ? "" : "s"} · ${summary.modelCount} cached model${summary.modelCount === 1 ? "" : "s"}`,
		health.join(" · "),
	];
}

export function buildHomeItems(providers: readonly DiscoveredProvider[]): SelectItem[] {
	const sourceItems = providers.map((provider) => {
		const availability = sourceAvailability(provider);
		const modelCount = provider.cachedModels?.length ?? 0;
		return {
			value: `provider:${provider.name}`,
			label: provider.name,
			description: `${availabilityLabel(availability)} · ${provider.serverType ?? "unknown server"} · ${modelCount} model${modelCount === 1 ? "" : "s"} · ${provider.baseUrl}`,
		};
	});
	return [
		...sourceItems,
		{ value: "add", label: "Add source", description: "Discover models from an OpenAI-compatible endpoint" },
		...(providers.length
			? [{ value: "rescan-all", label: "Re-scan all sources", description: "Refresh every catalogue; cached models remain on failure" }]
			: []),
		{ value: "diagnostics", label: "Diagnostics", description: "Inspect storage, health, and cached models" },
		{ value: "quit", label: "Close" },
	];
}

/** The counts of sources that were not scanned because of the engine state. No text for a zero count. */
function standbyText(summary: DiscoverySummary, separator: string): string {
	return [
		summary.standbyCount ? `${separator}${summary.standbyCount} engine not running` : "",
		summary.unknownCount ? `${separator}${summary.unknownCount} engine state unknown` : "",
	].join("");
}

function sourceStatusLine(provider: DiscoveredProvider): string {
	const status = sourceAvailability(provider);
	const modelCount = provider.cachedModels?.length ?? 0;
	return `- ${provider.name}: ${availabilityLabel(status)} · ${provider.serverType ?? "unknown"} · ${modelCount} model${modelCount === 1 ? "" : "s"} · ${provider.baseUrl}`;
}

export function formatDiscoveryStatus(
	providers: readonly DiscoveredProvider[],
	options: { storagePath?: string; home?: string } = {},
): string {
	const summary = summarizeSources(providers);
	const path = homeRelativePath(options.storagePath ?? STORAGE_PATH, options.home ?? process.env.HOME);
	const lines = [
		"Model Discovery",
		`Sources: ${summary.sourceCount}`,
		`Cached models: ${summary.modelCount}`,
		`Health: ${summary.readyCount} ready, ${summary.degradedCount} cached/degraded, ${summary.unavailableCount} unavailable, ${summary.unscannedCount} not scanned${standbyText(summary, ", ")}`,
		`Storage: ${path}`,
	];
	if (providers.length) lines.push(...providers.map(sourceStatusLine));
	else lines.push("No sources configured. In TUI mode, run /discover and choose Add source.");
	const diagnostic = getStorageDiagnostic();
	if (diagnostic) lines.push(`Warning: ${diagnostic.message}`);
	return lines.join("\n");
}

export interface DiagnosticsOptions {
	telemetryByProvider?: Record<string, DoctorCacheTelemetry>;
	adapterNotesByProvider?: Record<string, string>;
}

let cachedBundledRegistry: FamilyRegistry | undefined;

function getBundledRegistry(): FamilyRegistry {
	if (!cachedBundledRegistry) cachedBundledRegistry = loadBundledFamilies();
	return cachedBundledRegistry;
}

const TOKEN0_EFFORT_FAMILIES: ReadonlySet<string> = new Set([
	"qwen3.8",
	"qwen4",
	"gemma4",
	"muse-glimmer-1.5",
	"mistral5-nemochonk",
	"deepseek-v4.1",
	"deepseek-v4",
	"glm-5.3",
	"glm-5.2",
	"gpt-oss",
	"minimax-m3.1",
	"minimax-m3",
	"kimi-k3",
	"mistral-small-4",
]);

export function isToken0EffortFamily(familyId: string): boolean {
	return TOKEN0_EFFORT_FAMILIES.has(familyId) || familyId.startsWith("inkling");
}

function parseSemver(version: string): [number, number, number] | null {
	const m = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

function isVersionBelow(version: string, target: readonly [number, number, number]): boolean {
	const parsed = parseSemver(version);
	if (!parsed) return false;
	for (let i = 0; i < 3; i++) {
		if (parsed[i] !== target[i]) return parsed[i] < target[i];
	}
	return false;
}

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
	return tokens.toLocaleString("en-US");
}

function formatBytesGiB(bytes: number): string {
	if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
	if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MiB`;
	return `${bytes.toLocaleString("en-US")} B`;
}

function formatTtl(seconds: number): string {
	if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m (${seconds}s)`;
	return `${seconds}s`;
}

function formatTelemetryLines(telemetry: DoctorCacheTelemetry): string[] {
	const entries = telemetry.members?.length ? telemetry.members : [telemetry];
	const lines: string[] = [];
	for (const entry of entries) {
		const prefix = entry.member ? `live cache (${entry.member})` : "live cache";
		const parts: string[] = [];
		if (entry.engine === "oMLX") {
			if (entry.cacheEfficiency !== undefined) parts.push(`cache efficiency ${Number(entry.cacheEfficiency.toFixed(1))}%`);
			if (entry.cachedTokens !== undefined && entry.promptTokens !== undefined) {
				parts.push(`${formatCompactTokens(entry.cachedTokens)}/${formatCompactTokens(entry.promptTokens)} cached tok`);
			} else if (entry.cachedTokens !== undefined) {
				parts.push(`${formatCompactTokens(entry.cachedTokens)} cached tok`);
			}
			if (entry.avgPrefillTps !== undefined) parts.push(`avg prefill ${Math.round(entry.avgPrefillTps)} t/s`);
		} else if (entry.engine === "Basalt") {
			if (entry.elasticKvCeiling !== undefined) parts.push(`elastic KV ceiling ${entry.elasticKvCeiling.toLocaleString("en-US")}`);
			if (entry.serving !== undefined) parts.push(`serving ${entry.serving}`);
			if (entry.preemptions !== undefined) parts.push(`preemptions ${entry.preemptions}`);
			if (entry.lastCacheN !== undefined) parts.push(`last cache_n ${entry.lastCacheN.toLocaleString("en-US")}`);
		} else if (entry.engine === "llama.cpp") {
			if (entry.slotCount !== undefined) parts.push(`slots ${entry.busySlots ?? 0}/${entry.slotCount} busy`);
			if (entry.cachedTokens !== undefined) parts.push(`cached ${entry.cachedTokens.toLocaleString("en-US")} tok`);
		} else if (entry.engine === "Splash") {
			if (entry.cacheEfficiency !== undefined) parts.push(`hit rate ${Number(entry.cacheEfficiency.toFixed(1))}%`);
			const diskSuffix =
				entry.diskCachedTokens !== undefined && entry.diskCachedTokens > 0
					? ` (${formatCompactTokens(entry.diskCachedTokens)} disk)`
					: "";
			if (entry.cachedTokens !== undefined && entry.promptTokens !== undefined) {
				parts.push(`${formatCompactTokens(entry.cachedTokens)}/${formatCompactTokens(entry.promptTokens)} reused tok${diskSuffix}`);
			} else if (entry.cachedTokens !== undefined) {
				parts.push(`${formatCompactTokens(entry.cachedTokens)} reused tok${diskSuffix}`);
			} else if (entry.diskCachedTokens !== undefined) {
				parts.push(`${formatCompactTokens(entry.diskCachedTokens)} disk reused tok`);
			}
			if (entry.avgPrefillTps !== undefined) parts.push(`prefill ${Math.round(entry.avgPrefillTps)} t/s`);
			if (entry.avgDecodeTps !== undefined) parts.push(`decode ${Math.round(entry.avgDecodeTps)} t/s`);
			if (entry.draftAcceptanceRate !== undefined) {
				parts.push(`draft accept ${Number((entry.draftAcceptanceRate * 100).toFixed(1))}%`);
			}
			if (entry.diskUsedBytes !== undefined && entry.diskCapacityBytes !== undefined) {
				parts.push(`SSD ${formatBytesGiB(entry.diskUsedBytes)}/${formatBytesGiB(entry.diskCapacityBytes)}`);
			} else if (entry.diskUsedBytes !== undefined) {
				parts.push(`SSD ${formatBytesGiB(entry.diskUsedBytes)}`);
			}
			if (
				entry.diskWritesGated &&
				entry.diskWritesGated.toLowerCase() !== "no" &&
				entry.diskWritesGated.toLowerCase() !== "false"
			) {
				parts.push(`warning: disk writes gated (${entry.diskWritesGated})`);
			}
			if (entry.memoryPressure && entry.memoryPressure.toLowerCase() !== "normal") {
				parts.push(`warning: memory pressure ${entry.memoryPressure}`);
			}
			if (entry.thermalState) {
				const thermal = entry.thermalState.toLowerCase();
				if (thermal === "serious" || thermal === "critical") {
					parts.push(`warning: thermal ${entry.thermalState}`);
				}
			}
		} else if (entry.engine === "vLLM" || entry.engine === "SGLang") {
			if (entry.cacheHitPct !== undefined) parts.push(`prefix cache hit ${Number(entry.cacheHitPct.toFixed(1))}%`);
			if (entry.kvUsagePct !== undefined) parts.push(`KV cache usage ${Number(entry.kvUsagePct.toFixed(1))}%`);
			if (entry.runningRequests !== undefined) parts.push(`running ${entry.runningRequests}`);
		}
		if (parts.length > 0) lines.push(`${prefix}: ${parts.join(" · ")}`);
	}
	return lines;
}

function formatModelCacheLine(serverType: string, config: ModelConfig): string | null {
	const cache = config.cache;
	if (!cache) return null;

	if (serverType === "oMLX") {
		const parts: string[] = [];
		if (typeof cache.externalEngine === "string" && cache.externalEngine) {
			parts.push(
				cache.externalEngine.toLowerCase() === "splash"
					? "Splash disk cache (ignores X-oMLX-Cache)"
					: `external engine ${cache.externalEngine}`,
			);
		} else if (cache.externalEngine === null) {
			parts.push("native MLX cache");
		}
		if (cache.pinned === true) parts.push("pinned");
		return parts.length > 0 ? `${config.id}: cache · ${parts.join(" · ")}` : null;
	}

	if (serverType === "Basalt") {
		const warnings: string[] = [];
		const info: string[] = [];
		if (cache.kvFormat) info.push(`KV ${cache.kvFormat}`);
		if (cache.totalSlots === 1) {
			warnings.push("total_slots=1 (parallel subagents thrash KV)");
		} else if (cache.totalSlots !== undefined) {
			info.push(`${cache.totalSlots} slots`);
		}
		if (cache.engineVersion) {
			if (isVersionBelow(cache.engineVersion, [0, 9, 0])) {
				warnings.push(`Basalt ${cache.engineVersion} < 0.9.0 (respell >131K / post-tool-call fix in 0.9.0)`);
			} else {
				info.push(`Basalt ${cache.engineVersion}`);
			}
		}
		if (warnings.length > 0) {
			return `${config.id}: cache warning · ${warnings.join(" · ")}${info.length > 0 ? ` · ${info.join(" · ")}` : ""}`;
		}
		return info.length > 0 ? `${config.id}: cache · ${info.join(" · ")}` : null;
	}

	if (serverType === "llama.cpp") {
		const warnings: string[] = [];
		const info: string[] = [];
		if (cache.totalSlots === 1) {
			warnings.push("total_slots=1 (parallel subagents thrash KV)");
		} else if (cache.parallel === 1) {
			warnings.push("parallel=1 (parallel subagents thrash KV)");
		} else if (cache.totalSlots !== undefined) {
			info.push(`${cache.totalSlots} slots`);
		} else if (cache.parallel !== undefined) {
			info.push(`parallel ${cache.parallel}`);
		}
		if (cache.cacheRam === 0) {
			warnings.push("cache-ram=0 (host RAM prompt cache disabled)");
		} else if (cache.cacheRam !== undefined && cache.cacheRam > 0) {
			info.push(`cache-ram ${cache.cacheRam} MiB`);
		}
		if (cache.sleepIdleSeconds !== undefined && cache.sleepIdleSeconds > 0) {
			warnings.push(`sleep-idle-seconds=${cache.sleepIdleSeconds} (evicts KV + RAM cache on idle)`);
		}
		if (cache.routerMode === true && !cache.cacheDisk) {
			warnings.push("router mode without --cache-disk (model swaps lose prompt cache)");
		} else if (cache.cacheDisk) {
			info.push(typeof cache.cacheDisk === "string" ? `cache-disk ${cache.cacheDisk}` : "cache-disk on");
		}
		if (cache.isSleeping === true) info.push("sleeping");
		if (warnings.length > 0) {
			return `${config.id}: cache warning · ${warnings.join(" · ")}${info.length > 0 ? ` · ${info.join(" · ")}` : ""}`;
		}
		return info.length > 0 ? `${config.id}: cache · ${info.join(" · ")}` : null;
	}

	if (serverType === "Ollama") {
		const warnings: string[] = [];
		const info: string[] = [];
		if (
			cache.sizeBytes !== undefined &&
			cache.sizeVramBytes !== undefined &&
			cache.sizeVramBytes < cache.sizeBytes
		) {
			const pct = cache.sizeBytes > 0 ? Math.round((cache.sizeVramBytes / cache.sizeBytes) * 100) : 0;
			warnings.push(`CPU spill (${pct}% VRAM, ${formatBytesGiB(cache.sizeVramBytes)}/${formatBytesGiB(cache.sizeBytes)})`);
		}
		if (cache.expiresAt) info.push(`expires ${cache.expiresAt}`);
		if (warnings.length > 0 || info.length > 0 || cache.sizeBytes !== undefined || cache.sizeVramBytes !== undefined) {
			info.push("tip: OLLAMA_FLASH_ATTENTION=1 + OLLAMA_KV_CACHE_TYPE=q8_0");
			if (warnings.length > 0) {
				return `${config.id}: cache warning · ${warnings.join(" · ")} · ${info.join(" · ")}`;
			}
			return `${config.id}: cache · ${info.join(" · ")}`;
		}
		return null;
	}

	if (serverType === "LM Studio") {
		const warnings: string[] = [];
		const info: string[] = [];
		if (cache.kvOffloadToGpu === false) warnings.push("offload_kv_cache_to_gpu=false (KV cache on CPU)");
		if (cache.flashAttention === false) warnings.push("flash_attention=false");
		if (cache.parallel === 1) {
			warnings.push("parallel=1 (parallel requests contend for slot)");
		} else if (cache.parallel !== undefined) {
			info.push(`parallel ${cache.parallel}`);
		}
		if (cache.remainingTtlSeconds !== undefined) info.push(`TTL ${formatTtl(cache.remainingTtlSeconds)}`);
		if (cache.loadedEngine) info.push(`engine ${cache.loadedEngine}`);
		if (cache.contextCheckpoints !== undefined) info.push(`${cache.contextCheckpoints} checkpoints`);
		if (warnings.length > 0) {
			return `${config.id}: cache warning · ${warnings.join(" · ")}${info.length > 0 ? ` · ${info.join(" · ")}` : ""}`;
		}
		return info.length > 0 ? `${config.id}: cache · ${info.join(" · ")}` : null;
	}

	if (serverType === "Splash") {
		const warnings: string[] = [];
		const info: string[] = [];
		if (cache.splashLaterSystem === "unsupported") {
			warnings.push("later_system unsupported (mid-convo system messages rejected)");
		} else if (cache.splashLaterSystem === "native" || cache.splashLaterSystem === "patched") {
			info.push(`later_system ${cache.splashLaterSystem}`);
		}
		if (cache.splashLaterTools) info.push(`later_tools ${cache.splashLaterTools}`);
		if (cache.splashWeightsReleased === true) info.push("weights released (idle)");
		if (cache.splashPrepCapacity !== undefined) info.push(`prep slots ${cache.splashPrepCapacity}`);
		if (cache.splashGpuSharePercent !== undefined && cache.splashGpuSharePercent < 100) {
			info.push(`GPU share ${cache.splashGpuSharePercent}%`);
		}
		if (cache.splashDiskUsedBytes !== undefined && cache.splashDiskCapacityBytes !== undefined) {
			info.push(`SSD ${formatBytesGiB(cache.splashDiskUsedBytes)}/${formatBytesGiB(cache.splashDiskCapacityBytes)}`);
		} else if (cache.splashDiskUsedBytes !== undefined) {
			info.push(`SSD ${formatBytesGiB(cache.splashDiskUsedBytes)}`);
		}
		if (warnings.length > 0) {
			return `${config.id}: cache warning · ${warnings.join(" · ")}${info.length > 0 ? ` · ${info.join(" · ")}` : ""}`;
		}
		return info.length > 0 ? `${config.id}: cache · ${info.join(" · ")}` : null;
	}

	if (serverType === "vLLM") {
		const info: string[] = [];
		if (cache.engineVersion) info.push(`vLLM ${cache.engineVersion}`);
		return info.length > 0 ? `${config.id}: cache · ${info.join(" · ")}` : null;
	}

	if (serverType === "SGLang") {
		const warnings: string[] = [];
		const info: string[] = [];
		if (cache.sglangRadixCacheDisabled === true) {
			warnings.push("disable_radix_cache=true (RadixAttention prefix caching disabled)");
		}
		if (cache.engineVersion) info.push(`SGLang ${cache.engineVersion}`);
		if (cache.sglangMaxTotalTokens !== undefined) {
			info.push(`KV pool ${cache.sglangMaxTotalTokens.toLocaleString("en-US")} tok`);
		}
		if (warnings.length > 0) {
			return `${config.id}: cache warning · ${warnings.join(" · ")}${info.length > 0 ? ` · ${info.join(" · ")}` : ""}`;
		}
		return info.length > 0 ? `${config.id}: cache · ${info.join(" · ")}` : null;
	}

	return null;
}

/** `familyLines` is the text of `describeFamilyRegistry()` for the family data in use. */
export function buildDiagnosticsLines(
	providers: readonly DiscoveredProvider[],
	familyLines: readonly string[] = [],
	options: DiagnosticsOptions = {},
): string[] {
	const family = familyLines.length ? ["", "Model family data", ...familyLines.map((line) => `  ${line}`)] : [];
	const summary = summarizeSources(providers);
	const lines = [
		`Configuration: ${homeRelativePath(STORAGE_PATH)}`,
		`Sources: ${summary.sourceCount} · cached models: ${summary.modelCount}`,
		`Health: ${summary.readyCount} ready · ${summary.degradedCount} cached/degraded · ${summary.unavailableCount} unavailable · ${summary.unscannedCount} not scanned${standbyText(summary, " · ")}`,
	];
	const diagnostic = getStorageDiagnostic();
	if (diagnostic) lines.push(`Warning: ${diagnostic.message}`);
	if (!providers.length) {
		lines.push("", "No sources configured.", ...family);
		return lines;
	}
	const registry = getBundledRegistry();
	const token0Families = new Set<string>();
	lines.push("", "Configured sources");
	for (const provider of providers) {
		lines.push(sourceStatusLine(provider));
		lines.push(`  authentication: ${provider.apiKey ? "API key configured" : "anonymous"}`);
		if (provider.lastScanned) lines.push(`  last successful scan: ${new Date(provider.lastScanned).toLocaleString()}`);
		if (provider.lastScanError) lines.push(`  latest error: ${redactSecret(provider.lastScanError, provider.apiKey)}`);
		if (provider.lastScanSkipped === "engine-not-running") {
			lines.push(`  engine not running: the cached catalogue is in use · \`/discover source rescan ${provider.name}\` starts the engine`);
		}
		if (provider.lastScanSkipped === "engine-state-unknown") {
			lines.push(`  engine state unknown: llama-swap did not answer /running, so no scan was made · \`/discover source rescan ${provider.name}\` starts the engine`);
		}
		const adapterNote = options.adapterNotesByProvider?.[provider.name];
		if (adapterNote) lines.push(`  adapter: ${redactSecret(adapterNote, provider.apiKey)}`);
		const telemetry = options.telemetryByProvider?.[provider.name];
		if (telemetry) {
			for (const telemetryLine of formatTelemetryLines(telemetry)) {
				lines.push(`  ${redactSecret(telemetryLine, provider.apiKey)}`);
			}
		}
		const serverType = provider.serverType ?? "";
		for (const raw of provider.cachedModels ?? []) {
			const config = extractModelConfig(raw);
			const effectiveServerType = config.serverType ?? serverType;
			// A value from another model is an estimate. The report shows measured values only.
			if (config.contextWindowFrom !== "other-model") {
				const warning = contextLimitWarning(effectiveServerType, config);
				if (warning) lines.push(`  ${config.id}: ${warning}`);
			}
			if (!isModelHidden(provider, config)) {
				const cacheLine = formatModelCacheLine(effectiveServerType, config);
				if (cacheLine) lines.push(`  ${redactSecret(cacheLine, provider.apiKey)}`);
				const resolved = resolveModel(provider, config, registry, effectiveServerType);
				const ctxWarn = agentContextWarning(resolved);
				if (ctxWarn) lines.push(`  ${config.id}: ${ctxWarn}`);
				if (
					!resolved.hidden &&
					resolved.family &&
					isToken0EffortFamily(resolved.family.id) &&
					(resolved.baseThinkingLevelMap !== undefined || provider.modelProfileRouting?.[config.id]?.enabled === true)
				) {
					token0Families.add(resolved.family.label);
				}
			}
		}
		for (const invalid of getInvalidModelProfiles(provider)) {
			lines.push(`  invalid preset kept in the file, not registered: ${invalid.modelId}@${invalid.slug} (${invalid.error})`);
		}
	}
	if (token0Families.size > 0) {
		lines.push(
			"",
			`Cache note: switching thinking level mid-session invalidates prefix KV on ${[...token0Families].join(", ")} (effort injected at token 0); sampling-only changes keep 100% cache hit.`,
		);
	}
	lines.push(...family);
	return lines;
}
