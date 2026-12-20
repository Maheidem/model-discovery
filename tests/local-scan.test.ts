/**
 * Unit tests for read-only localhost server auto-discovery (extensions/local-scan.ts).
 * Uses ephemeral local HTTP mock servers on 127.0.0.1 — no live servers or network needed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	DEFAULT_LOCAL_SCAN_TARGETS,
	formatLocalScanLines,
	scanLocalServers,
	type DiscoveredLocalServer,
} from "../extensions/local-scan.ts";
import { upstreamMember } from "../extensions/providers.ts";

// ---------------------------------------------------------------------------
// Mock HTTP server helper
// ---------------------------------------------------------------------------

interface MockServer {
	url: string;
	port: number;
	hits: () => string[];
	close: () => Promise<void>;
}

async function startMockServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockServer> {
	const paths: string[] = [];
	const server: Server = createServer((req, res) => {
		paths.push(req.url ?? "");
		handler(req, res);
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			resolve({
				url: `http://127.0.0.1:${port}`,
				port,
				hits: () => [...paths],
				close: () =>
					new Promise<void>((done) => {
						server.closeAllConnections?.();
						server.close(() => done());
					}),
			});
		});
	});
}

async function allocateClosedPort(): Promise<number> {
	const server = createServer();
	return new Promise((resolve, reject) => {
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close((err) => {
				if (err) reject(err);
				else resolve(port);
			});
		});
	});
}

// ---------------------------------------------------------------------------
// Default target list
// ---------------------------------------------------------------------------

test("DEFAULT_LOCAL_SCAN_TARGETS covers all well-known localhost inference ports safely", () => {
	assert.deepEqual(
		DEFAULT_LOCAL_SCAN_TARGETS.map((t) => [t.url, t.hint]),
		[
			["http://127.0.0.1:8123", "oMLX"],
			["http://127.0.0.1:8000", "Splash / vLLM"],
			["http://127.0.0.1:8080", "llama.cpp / llama-swap"],
			["http://127.0.0.1:8081", "llama.cpp router"],
			["http://127.0.0.1:11434", "Ollama"],
			["http://127.0.0.1:1234", "LM Studio"],
			["http://127.0.0.1:30000", "SGLang"],
		],
	);
	for (const target of DEFAULT_LOCAL_SCAN_TARGETS) {
		assert.equal(upstreamMember(target.url), null, `${target.url} must not target /upstream/*`);
	}
});

// ---------------------------------------------------------------------------
// Live engine detection (oMLX, Splash, llama.cpp, Ollama)
// ---------------------------------------------------------------------------

test("discovers live oMLX, Splash, llama.cpp, and Ollama servers in parallel", async () => {
	const omlx = await startMockServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json", Server: "uvicorn" });
			res.end(
				JSON.stringify({
					object: "list",
					data: [
						{ id: "Qwen3.8-27B", owned_by: "omlx" },
						{ id: "Gemma-4-27B", owned_by: "omlx" },
					],
				}),
			);
			return;
		}
		res.writeHead(404).end();
	});

	const splash = await startMockServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json", Server: "splash/0.5.0" });
			res.end(
				JSON.stringify({
					object: "list",
					data: [{ id: "qwen3-coder-30b", owned_by: "splash" }],
				}),
			);
			return;
		}
		res.writeHead(404).end();
	});

	const llamacpp = await startMockServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json", Server: "llama.cpp" });
			res.end(
				JSON.stringify({
					object: "list",
					data: [{ id: "gemma-3-27b.gguf", owned_by: "llamacpp" }],
				}),
			);
			return;
		}
		res.writeHead(404).end();
	});

	const ollama = await startMockServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					object: "list",
					data: [
						{ id: "llama3.2:8b", owned_by: "library" },
						{ id: "qwen3:32b", owned_by: "library" },
						{ id: "nomic-embed-text:latest", owned_by: "library" },
					],
				}),
			);
			return;
		}
		res.writeHead(404).end();
	});

	try {
		const results = await scanLocalServers({
			targets: [
				{ url: omlx.url, hint: "oMLX" },
				{ url: splash.url, hint: "Splash / vLLM" },
				{ url: llamacpp.url, hint: "llama.cpp / llama-swap" },
				{ url: ollama.url, hint: "Ollama" },
			],
			timeoutMs: 1_000,
		});

		assert.equal(results.length, 4);
		assert.deepEqual(
			results.map((r) => ({
				url: r.url,
				serverType: r.serverType,
				modelCount: r.modelCount,
				authRequired: r.authRequired,
				alreadyConfigured: r.alreadyConfigured,
				existingSourceName: r.existingSourceName,
			})),
			[
				{
					url: omlx.url,
					serverType: "oMLX",
					modelCount: 2,
					authRequired: false,
					alreadyConfigured: false,
					existingSourceName: undefined,
				},
				{
					url: splash.url,
					serverType: "Splash",
					modelCount: 1,
					authRequired: false,
					alreadyConfigured: false,
					existingSourceName: undefined,
				},
				{
					url: llamacpp.url,
					serverType: "llama.cpp",
					modelCount: 1,
					authRequired: false,
					alreadyConfigured: false,
					existingSourceName: undefined,
				},
				{
					url: ollama.url,
					serverType: "Ollama",
					modelCount: 3,
					authRequired: false,
					alreadyConfigured: false,
					existingSourceName: undefined,
				},
			],
		);
		for (const r of results) {
			assert.equal(typeof r.latencyMs, "number");
			assert.ok(r.latencyMs >= 0);
		}
	} finally {
		await Promise.all([omlx.close(), splash.close(), llamacpp.close(), ollama.close()]);
	}
});

// ---------------------------------------------------------------------------
// Authenticated servers (HTTP 401 / 403) & false-positive rejection
// ---------------------------------------------------------------------------

test("detects authenticated 401/403 inference servers and ignores unrelated non-inference services", async () => {
	// Real oMLX pattern: HTTP 401 with Server: uvicorn + JSON detail "API key required"
	const authOmlx = await startMockServer((_req, res) => {
		res.writeHead(401, { "Content-Type": "application/json", Server: "uvicorn" });
		res.end(JSON.stringify({ detail: "API key required" }));
	});

	// Authenticated Splash with Server header identifying Splash directly
	const authSplash = await startMockServer((_req, res) => {
		res.writeHead(401, {
			"Content-Type": "application/json",
			Server: "splash/0.6.0",
			"WWW-Authenticate": "Bearer",
		});
		res.end(JSON.stringify({ error: { message: "Unauthorized", type: "authentication_error" } }));
	});

	// Proxied 403 with no inference Server header, only JSON authentication error body
	const authProxied403 = await startMockServer((_req, res) => {
		res.writeHead(403, { "Content-Type": "application/json", Server: "nginx" });
		res.end(JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error" } }));
	});

	// Unrelated nginx 403 HTML page -> must be discarded
	const randomHtml403 = await startMockServer((_req, res) => {
		res.writeHead(403, { "Content-Type": "text/html", Server: "nginx" });
		res.end("<html><body>403 Forbidden</body></html>");
	});

	// Unrelated Apache 401 Basic Auth HTML page -> must be discarded
	const randomBasic401 = await startMockServer((_req, res) => {
		res.writeHead(401, {
			"Content-Type": "text/html",
			Server: "Apache/2.4",
			"WWW-Authenticate": 'Basic realm="Admin"',
		});
		res.end("<html><body>Login required</body></html>");
	});

	// Unrelated 200 HTML app & non-OpenAI JSON API -> must be discarded
	const randomHtml200 = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/html" });
		res.end("<html><body>Hello</body></html>");
	});
	const randomJson200 = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true, data: [1, 2, 3] }));
	});

	try {
		const results = await scanLocalServers({
			targets: [
				{ url: authOmlx.url, hint: "oMLX" },
				{ url: authSplash.url, hint: "Splash / vLLM" },
				{ url: authProxied403.url, hint: "SGLang" },
				{ url: randomHtml403.url, hint: "oMLX" },
				{ url: randomBasic401.url, hint: "Splash / vLLM" },
				{ url: randomHtml200.url, hint: "llama.cpp" },
				{ url: randomJson200.url, hint: "Ollama" },
			],
			timeoutMs: 1_000,
		});

		assert.equal(results.length, 3);
		assert.equal(results[0].url, authOmlx.url);
		assert.equal(results[0].serverType, "oMLX");
		assert.equal(results[0].authRequired, true);
		assert.equal(results[0].modelCount, undefined);

		assert.equal(results[1].url, authSplash.url);
		assert.equal(results[1].serverType, "Splash");
		assert.equal(results[1].authRequired, true);
		assert.equal(results[1].modelCount, undefined);

		assert.equal(results[2].url, authProxied403.url);
		assert.equal(results[2].serverType, "SGLang");
		assert.equal(results[2].authRequired, true);
		assert.equal(results[2].modelCount, undefined);
	} finally {
		await Promise.all([
			authOmlx.close(),
			authSplash.close(),
			authProxied403.close(),
			randomHtml403.close(),
			randomBasic401.close(),
			randomHtml200.close(),
			randomJson200.close(),
		]);
	}
});

// ---------------------------------------------------------------------------
// Unreachable ports, timeouts, and AbortSignal
// ---------------------------------------------------------------------------

test("fast-fails unreachable ports and slow timeouts without throwing", async () => {
	const closedPort = await allocateClosedPort();
	const hanging = await startMockServer((_req, _res) => {
		// Intentionally never respond so timeout triggers.
	});
	const fast = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json", Server: "llama.cpp" });
		res.end(JSON.stringify({ data: [{ id: "qwen3.gguf", owned_by: "llamacpp" }] }));
	});

	try {
		const start = performance.now();
		const results = await scanLocalServers({
			targets: [
				{ url: `http://127.0.0.1:${closedPort}`, hint: "oMLX" },
				{ url: hanging.url, hint: "Splash / vLLM" },
				{ url: fast.url, hint: "llama.cpp" },
			],
			timeoutMs: 120,
		});
		const elapsed = performance.now() - start;

		assert.equal(results.length, 1);
		assert.equal(results[0].url, fast.url);
		assert.equal(results[0].serverType, "llama.cpp");
		assert.ok(elapsed < 1_500, `expected fast scan timeout, got ${elapsed}ms`);
	} finally {
		await Promise.all([hanging.close(), fast.close()]);
	}
});

test("honors an already-aborted AbortSignal without sending requests", async () => {
	const srv = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "m", owned_by: "omlx" }] }));
	});
	const controller = new AbortController();
	controller.abort();

	try {
		const results = await scanLocalServers({
			targets: [{ url: srv.url, hint: "oMLX" }],
			signal: controller.signal,
		});
		assert.deepEqual(results, []);
		assert.deepEqual(srv.hits(), []);
	} finally {
		await srv.close();
	}
});

// ---------------------------------------------------------------------------
// localhost vs 127.0.0.1 deduplication, existingSources matching & sorting
// ---------------------------------------------------------------------------

test("matches localhost and 127.0.0.1 identically against existingSources and sorts new before configured", async () => {
	// Make server 1 slower than server 2 to prove ordering is deterministic, not race-based.
	const configuredFirst = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "m1", owned_by: "omlx" }] }));
	});

	const newSlow = await startMockServer((_req, res) => {
		setTimeout(() => {
			res.writeHead(200, { "Content-Type": "application/json", Server: "splash/0.5.0" });
			res.end(JSON.stringify({ data: [{ id: "m2", owned_by: "splash" }] }));
		}, 40);
	});

	const configuredSecond = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "llama3:8b", owned_by: "library" }] }));
	});

	const newFast = await startMockServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "application/json", Server: "llama.cpp" });
		res.end(JSON.stringify({ data: [{ id: "m4.gguf", owned_by: "llamacpp" }] }));
	});

	try {
		const results = await scanLocalServers({
			targets: [
				{ url: `http://127.0.0.1:${configuredFirst.port}`, hint: "oMLX" },
				// Duplicate of target 0 using localhost + /v1 -> must be deduplicated
				{ url: `http://localhost:${configuredFirst.port}/v1/`, hint: "oMLX" },
				{ url: newSlow.url, hint: "Splash / vLLM" },
				{ url: `http://localhost:${configuredSecond.port}`, hint: "Ollama" },
				{ url: newFast.url, hint: "llama.cpp" },
			],
			existingSources: [
				// Configured using localhost + /v1/ while target is 127.0.0.1
				{ name: "local-mac", baseUrl: `http://localhost:${configuredFirst.port}/v1/` },
				// Configured using 127.0.0.1 while target is localhost
				{ name: "local-ollama", baseUrl: `http://127.0.0.1:${configuredSecond.port}` },
			],
			timeoutMs: 1_000,
		});

		assert.equal(configuredFirst.hits().length, 1, "duplicate localhost/127.0.0.1 targets must only probe once");
		assert.equal(results.length, 4);

		// New servers first (in target order: newSlow before newFast despite latency),
		// then configured servers (in target order: configuredFirst before configuredSecond).
		assert.deepEqual(
			results.map((r) => ({
				url: r.url,
				alreadyConfigured: r.alreadyConfigured,
				existingSourceName: r.existingSourceName,
			})),
			[
				{ url: newSlow.url, alreadyConfigured: false, existingSourceName: undefined },
				{ url: newFast.url, alreadyConfigured: false, existingSourceName: undefined },
				{ url: `http://127.0.0.1:${configuredFirst.port}`, alreadyConfigured: true, existingSourceName: "local-mac" },
				{ url: `http://localhost:${configuredSecond.port}`, alreadyConfigured: true, existingSourceName: "local-ollama" },
			],
		);
	} finally {
		await Promise.all([
			configuredFirst.close(),
			newSlow.close(),
			configuredSecond.close(),
			newFast.close(),
		]);
	}
});

// ---------------------------------------------------------------------------
// Strict L019: upstreamMember skip guard
// ---------------------------------------------------------------------------

test("strict L019: skips any target with /upstream/<member> without sending a request", async () => {
	const proxy = await startMockServer((req, res) => {
		if (req.url === "/v1/models") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "qwen3", owned_by: "llama-swap" }] }));
			return;
		}
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ data: [{ id: "should-never-be-hit", owned_by: "library" }] }));
	});

	try {
		const results = await scanLocalServers({
			targets: [
				{ url: `${proxy.url}/upstream/ollama`, hint: "Ollama" },
				{ url: `${proxy.url}/upstream/lmstudio/v1`, hint: "LM Studio" },
				{ url: `127.0.0.1:${proxy.port}/upstream/basalt`, hint: "Basalt" },
				{ url: proxy.url, hint: "llama.cpp / llama-swap" },
			],
			timeoutMs: 1_000,
		});

		assert.deepEqual(proxy.hits(), ["/v1/models"]);
		assert.equal(results.length, 1);
		assert.equal(results[0].url, proxy.url);
		assert.equal(results[0].serverType, "llama-swap");
	} finally {
		await proxy.close();
	}
});

// ---------------------------------------------------------------------------
// formatLocalScanLines
// ---------------------------------------------------------------------------

test("formatLocalScanLines formats empty, populated, authRequired, and configured results safely", () => {
	const empty = formatLocalScanLines([]);
	assert.equal(empty.length, 1);
	assert.match(empty[0], /no local inference servers found/i);

	const sample: DiscoveredLocalServer[] = [
		{
			url: "http://127.0.0.1:8000",
			serverType: "Splash",
			modelCount: 1,
			authRequired: false,
			alreadyConfigured: false,
			latencyMs: 7,
		},
		{
			url: "http://user:super-secret@127.0.0.1:8123",
			serverType: "oMLX",
			authRequired: true,
			alreadyConfigured: false,
			latencyMs: 4,
		},
		{
			url: "http://127.0.0.1:11434",
			serverType: "Ollama",
			modelCount: 3,
			authRequired: false,
			alreadyConfigured: true,
			existingSourceName: "local-ollama",
			latencyMs: 9,
		},
	];

	const lines = formatLocalScanLines(sample);
	assert.equal(lines.length, 4);
	assert.equal(lines[0], "Found 3 local servers (2 new, 1 configured):");
	assert.ok(lines[1].includes("[new]"));
	assert.ok(lines[1].includes("Splash"));
	assert.ok(lines[1].includes("1 model, 7ms"));
	assert.ok(lines[1].includes("/discover source add http://127.0.0.1:8000"));

	assert.ok(lines[2].includes("[new]"));
	assert.ok(lines[2].includes("oMLX"));
	assert.ok(lines[2].includes("auth required, 4ms"));
	assert.ok(lines[2].includes("/discover source add http://127.0.0.1:8123"));
	assert.ok(!lines[2].includes("super-secret"), "must not leak credentials in formatted output");

	assert.ok(lines[3].includes("[configured: local-ollama]"));
	assert.ok(lines[3].includes("Ollama"));
	assert.ok(lines[3].includes("3 models, 9ms"));
	assert.ok(!lines[3].includes("/discover source add"), "configured servers should not suggest source add");
});
