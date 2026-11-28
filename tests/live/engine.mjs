// engine.mjs <config path> <source> running | start [model id ...] | ids | context <model id> | swapback <model id> <member>
//
// Read or change the state of one llama-swap member (an engine on the desktop).
// A source with the base URL `<origin>/upstream/<member>` is one member. A request to that URL
// starts the member and stops the other members. `GET <origin>/running` has no side effect.
//
//   running    Print the members that run now. This is the only command that is always safe.
//   start      Start the member of the source (GET <base>/v1/models). Wait until /running shows it as ready.
//              Then wait, up to 60 s, until GET <base>/v1/models lists each given model id and at least one id.
//              An empty list at the time limit fails. Ids that are still missing are printed, and the start passes. llama-swap shows "ready" when its health check (/v1/models) answers 200. On 2026-11-28
//              LM Studio answered that check for about 2 s with only its built-in embedding model, while it
//              read its model store. Print the two wait times.
//   ids        Print the model ids of the engine (GET <base>/v1/models). Refused when the member does not run.
//   context    Print the loaded and the maximum context window that the engine reports for one model.
//              Ollama: /api/ps `context_length`. LM Studio: /api/v0/models `loaded_context_length`.
//              Refused when the member does not run.
//   swapback   Send one plain chat to a source with no /upstream path (the default member).
//              Wait until /running shows <member> as ready.
//
// The API key comes from the config file. The script never prints it.
// Exit code: 0 = done, 1 = refused or failed, 2 = wrong arguments.
import fs from "node:fs";

const [configPath, sourceName, op, arg1, arg2, ...rest] = process.argv.slice(2);
const OPS = { running: 0, start: 0, ids: 0, context: 1, swapback: 2 };
if (!configPath || !sourceName || !(op in OPS) || [arg1, arg2].filter(Boolean).length < OPS[op]) {
	console.error("usage: engine.mjs <config path> <source> running | start [model id ...] | ids | context <model id> | swapback <model id> <member>");
	process.exit(2);
}
const source = JSON.parse(fs.readFileSync(configPath, "utf8")).find((entry) => entry.name === sourceName);
if (!source) {
	console.error(`engine.mjs: the config has no source "${sourceName}"`);
	process.exit(2);
}
const base = String(source.baseUrl).replace(/\/+$/, "");
const origin = new URL(base).origin;
const member = /\/upstream\/([^/]+)/.exec(base)?.[1] ?? null;
const headers = { "content-type": "application/json" };
if (source.apiKey) headers.Authorization = "Bearer " + source.apiKey;
const safe = (text) => (source.apiKey ? String(text).split(source.apiKey).join("***") : String(text));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url, timeoutMs = 15_000) {
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
	if (!response.ok) throw new Error(`${url.replace(origin, "")}: HTTP ${response.status}`);
	return response.json();
}

/** The members that run now: [{ member, state }]. This request starts no engine. */
async function running() {
	const body = await getJson(origin + "/running", 8_000);
	return (Array.isArray(body?.running) ? body.running : []).map((entry) => ({
		member: String(entry.model),
		state: String(entry.state),
	}));
}

const isReady = (list, name) => list.some((entry) => entry.member === name && entry.state === "ready");

/** Wait until /running shows the member as ready. A cold start took 3.5 to 14 seconds on 2026-11-27. */
async function waitReady(name, seconds) {
	const end = Date.now() + seconds * 1000;
	for (;;) {
		const list = await running();
		if (isReady(list, name)) return list;
		if (Date.now() > end) throw new Error(`/running does not show "${name}" as ready after ${seconds} s: ${JSON.stringify(list)}`);
		await sleep(1000);
	}
}

/** The model ids of GET <base>/v1/models. */
async function modelIds(timeoutMs) {
	const body = await getJson(base + "/v1/models", timeoutMs);
	return (Array.isArray(body?.data) ? body.data : []).map((entry) => String(entry.id));
}

/**
 * Wait until the model list has each id of `want`, and at least one id.
 * At the time limit: an empty list throws. A list without some ids of `want` returns them as `missing`,
 * thus only the rows of those models are "not run".
 * The member runs, thus each request goes to the engine that runs and stops no other engine.
 */
async function waitList(want, seconds) {
	const end = Date.now() + seconds * 1000;
	for (;;) {
		const ids = await modelIds(15_000);
		const missing = want.filter((id) => !ids.includes(id));
		if (ids.length > 0 && missing.length === 0) return { ids, missing };
		if (Date.now() > end) {
			if (ids.length === 0) throw new Error(`after ${seconds} s, GET /v1/models lists no id`);
			return { ids, missing };
		}
		await sleep(1000);
	}
}

/** Stop when the member of the source does not run. Thus a read command never starts an engine. */
async function needMember() {
	if (!member) throw new Error(`the base URL of "${sourceName}" has no /upstream/<member> path`);
	const list = await running();
	if (!isReady(list, member)) throw new Error(`refused: the member "${member}" does not run now (${JSON.stringify(list)}). No request went to the engine.`);
}

try {
	if (op === "running") {
		console.log(JSON.stringify(await running()));
	} else if (op === "start") {
		if (!member) throw new Error(`the base URL of "${sourceName}" has no /upstream/<member> path`);
		const want = [arg1, arg2, ...rest].filter(Boolean);
		const t0 = Date.now();
		await getJson(base + "/v1/models", 120_000);
		const list = await waitReady(member, 120);
		const t1 = Date.now();
		const { ids, missing } = await waitList(want, 60);
		const t2 = Date.now();
		const rows = missing.length
			? `${want.length - missing.length} of ${want.length} row model(s) are in it; not in it after the time limit: ${JSON.stringify(missing)}`
			: `the ${want.length} row model(s) are in it`;
		console.log(
			`start ${member}: ready after ${((t1 - t0) / 1000).toFixed(1)} s, model list after ${((t2 - t1) / 1000).toFixed(1)} s more ` +
				`(${ids.length} id(s), ${rows}). running: ${JSON.stringify(list)}`,
		);
	} else if (op === "ids") {
		await needMember();
		const body = await getJson(base + "/v1/models");
		console.log(JSON.stringify((Array.isArray(body?.data) ? body.data : []).map((entry) => String(entry.id))));
	} else if (op === "context") {
		await needMember();
		let found = null;
		if (member === "ollama") {
			// /api/ps lists only the loaded models. The name can have the tag ":latest".
			const body = await getJson(base + "/api/ps");
			const entry = (Array.isArray(body?.models) ? body.models : []).find((item) => [arg1, arg1 + ":latest"].includes(String(item.name)));
			found = { endpoint: "/api/ps", field: "context_length", loaded: entry?.context_length ?? null, max: null };
		} else if (member === "lmstudio") {
			const body = await getJson(base + "/api/v0/models");
			const entry = (Array.isArray(body?.data) ? body.data : []).find((item) => String(item.id) === arg1);
			found = { endpoint: "/api/v0/models", field: "loaded_context_length", loaded: entry?.loaded_context_length ?? null, max: entry?.max_context_length ?? null, state: entry?.state ?? null };
		} else {
			throw new Error(`no context reader for the member "${member}"`);
		}
		console.log(JSON.stringify({ member, model: arg1, time: new Date().toISOString(), ...found }));
		if (typeof found.loaded !== "number") process.exit(1);
	} else if (op === "swapback") {
		if (member) throw new Error(`refused: "${sourceName}" is the member "${member}". The swap-back chat goes to a source with no /upstream path.`);
		console.log(`before: ${JSON.stringify(await running())}`);
		const t0 = Date.now();
		const response = await fetch(base + "/v1/chat/completions", {
			method: "POST",
			headers,
			body: JSON.stringify({ model: arg1, messages: [{ role: "user", content: "hi" }], max_tokens: 20 }),
			signal: AbortSignal.timeout(300_000),
		});
		await response.text();
		console.log(`chat: POST /v1/chat/completions model=${arg1} HTTP ${response.status} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
		if (!response.ok) process.exit(1);
		console.log(`after: ${JSON.stringify(await waitReady(arg2, 60))}`);
	}
} catch (error) {
	console.error(`engine.mjs: ${sourceName} ${op} failed: ${safe(error?.message ?? error)}`);
	process.exit(1);
}
