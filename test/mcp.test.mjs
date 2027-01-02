// End-to-end test of the /mcp connector: the real Worker in workerd (wrangler dev, local KV and D1), signed in to and called
// by the official MCP clients, the current one and the v1 SDK that older apps use.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as TransportV1 } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const OWNER = "owner@example.com";
const PASSWORD = "correct horse battery";
const CLAUDE = { id: "https://claude.ai/oauth/mcp-oauth-client-metadata", redirect: "https://claude.ai/api/mcp/auth_callback" };
const CHATGPT = { id: "https://chatgpt.com/oauth/client.json", redirect: "https://chatgpt.com/connector_platform_oauth_redirect" };
const TOOLS = ["analyze_image", "browser_navigate", "create_artifact", "get_artifact", "search_knowledge", "translate", "web_search"];
let base, dev, dir, ip = 0;

const post = (path, body, headers = {}) => fetch(base + path, { method: "POST", headers: { "X-Test-IP": `203.0.113.${++ip}`, ...headers }, body, redirect: "manual" });
const allow = (list) => post("/__test/allow", list);
const SETUP_CODE = "fedcba9876543210fedcba9876543210";
/** Makes an account with the setup link and signs in, then sets the allow list to `listAfter`. */
const register = async (email, listAfter) => {
  await allow(email);
  await post("/__test/code", SETUP_CODE);
  assert.equal((await post(`/setup?code=${SETUP_CODE}`, new URLSearchParams({ email, password: PASSWORD, repeat: PASSWORD }), { "Content-Type": "application/x-www-form-urlencoded" })).status, 201);
  await post("/__test/code", "");
  await allow(listAfter);
  const r = await post("/api/auth/login", JSON.stringify({ email, password: PASSWORD }));
  assert.equal(r.status, 200);
  return r.json();
};
const sql = async (query, ...params) => (await post("/__test/sql", JSON.stringify({ sql: query, params }))).json();

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "nexus-mcp-"));
  // The real config minus what needs a Cloudflare login, so routing, flags and limits are the ones that ship.
  const strip = (s) => s.replace(/^\s*\/\/.*$/gm, "").replace(/, ?\/\/ .*$/gm, ",");
  const real = JSON.parse(strip(readFileSync("wrangler.jsonc", "utf8")));
  const config = {
    name: "nexus-mcp-test", main: resolve("test/mcp-harness.ts"), compatibility_date: real.compatibility_date, compatibility_flags: real.compatibility_flags,
    assets: { ...real.assets, directory: resolve("public"), run_worker_first: [...real.assets.run_worker_first, "/__test/*"] },
    kv_namespaces: real.kv_namespaces, ratelimits: real.ratelimits, d1_databases: [{ ...real.d1_databases[0], migrations_dir: resolve("migrations") }],
    durable_objects: { bindings: [{ name: "NEXUS_MCP", class_name: "NexusMCP" }, { name: "RATE_LIMITER", class_name: "RateLimiter" }] }, migrations: [{ tag: "v1", new_sqlite_classes: ["NexusMCP", "RateLimiter"] }],
  };
  const file = join(dir, "wrangler.json");
  writeFileSync(file, JSON.stringify(config));
  const wrangler = resolve("node_modules/wrangler/bin/wrangler.js");
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
  execFileSync(process.execPath, [wrangler, "d1", "migrations", "apply", "nemotron-nexus-db", "--local", "-c", file], { env, stdio: "pipe" });
  const port = await new Promise((done) => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => done(p)); }); });
  base = `http://localhost:${port}`;
  dev = spawn(process.execPath, [wrangler, "dev", "-c", file, "--port", String(port), "--inspector-port", "0"], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  dev.stdout.on("data", (d) => { log += d; }); dev.stderr.on("data", (d) => { log += d; });
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    if (i > 240 || dev.exitCode !== null) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}, { timeout: 90_000 });

after(() => { if (dev?.pid) try { process.kill(-dev.pid); } catch {} if (dir) rmSync(dir, { recursive: true, force: true }); });

function authorizeUrl(app, challenge, extra = {}) {
  return `${base}/authorize?${new URLSearchParams({ response_type: "code", client_id: app.id, redirect_uri: app.redirect, scope: "mcp offline_access", state: "st", code_challenge: challenge, code_challenge_method: "S256", resource: `${base}/mcp`, ...extra })}`;
}
/** Opens the sign-in page like a browser (a navigation) and submits it. */
async function submitPage(url, fields) {
  const shown = await fetch(url, { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" }, redirect: "manual" });
  const html = await shown.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const cookie = shown.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const res = await fetch(url, { method: "POST", redirect: "manual", headers: { Cookie: cookie, "X-Test-IP": `198.51.100.${++ip}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle: handle ?? "", decision: "approve", ...fields }) });
  return { shown, html, res };
}
async function signIn(app, email = OWNER) {
  const verifier = randomBytes(32).toString("base64url");
  const { res } = await submitPage(authorizeUrl(app, createHash("sha256").update(verifier).digest("base64url")), { email, password: PASSWORD });
  assert.equal(res.status, 302, await res.clone().text());
  const back = new URL(res.headers.get("Location"));
  assert.equal(back.origin + back.pathname, app.redirect);
  assert.equal(back.searchParams.get("state"), "st");
  assert.equal(back.searchParams.get("iss"), base);
  const token = await post("/oauth/token", new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: app.redirect, client_id: app.id, code_verifier: verifier, resource: `${base}/mcp` }));
  assert.equal(token.status, 200, await token.clone().text());
  return token.json();
}
async function connect(token) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
const rpc = (token, method = "tools/list", headers = {}) => post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }), { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers });

test("with no allow list the connector is closed to everyone", async () => {
  await register(OWNER, "");
  const r = await fetch(authorizeUrl(CLAUDE, "x".repeat(43)));
  assert.equal(r.status, 503);
  assert.match(await r.text(), /switched off/);
  await allow(` Owner@Example.com , `);
});

test("discovery answers what Claude and ChatGPT look for", async () => {
  const r = await rpc();
  assert.equal(r.status, 401);
  const challenge = r.headers.get("WWW-Authenticate");
  assert.match(challenge, /^Bearer /);
  const prm = await (await fetch(challenge.match(/resource_metadata="([^"]+)"/)[1])).json();
  assert.equal(prm.resource, `${base}/mcp`);
  assert.deepEqual(prm.authorization_servers, [base]);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, base);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.ok(as.token_endpoint_auth_methods_supported.includes("none"));
  assert.ok(as.scopes_supported.includes("offline_access"));
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.ok(as.registration_endpoint);
});

test("strangers get nothing: app sessions, made-up tokens, other accounts and wrong passwords", async () => {
  const stranger = await register("stranger@example.com", OWNER);
  for (const token of [undefined, "nope", "a:b:c", stranger.token]) assert.equal((await rpc(token)).status, 401);
  const url = authorizeUrl(CLAUDE, "x".repeat(43));
  for (const fields of [{ email: "stranger@example.com", password: PASSWORD }, { email: OWNER, password: "wrong password!!" }, { email: "", password: "" }]) {
    const { res } = await submitPage(url, fields);
    assert.equal(res.status, 401);
    assert.match(await res.text(), /can&#39;t open this connector/);
  }
  const denied = await submitPage(url, { decision: "deny" });
  assert.equal(new URL(denied.res.headers.get("Location")).searchParams.get("error"), "access_denied");
  // No cookie from the page: a form posted from another site cannot approve.
  const forged = await post(new URL(url).pathname + new URL(url).search, new URLSearchParams({ handle: "x", decision: "approve", email: OWNER, password: PASSWORD }), { "Content-Type": "application/x-www-form-urlencoded" });
  assert.equal(forged.status, 400);
  const evil = await fetch(authorizeUrl({ ...CLAUDE, redirect: "https://evil.example/cb" }, "x".repeat(43)), { redirect: "manual" });
  assert.equal(evil.status, 400);
});

test("guessing passwords on the sign-in page is rate limited", async () => {
  const url = authorizeUrl(CLAUDE, "x".repeat(43));
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await fetch(url, { method: "POST", headers: { "X-Test-IP": "192.0.2.9", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ decision: "approve", handle: "x", email: OWNER, password: "guess-number-" + i }) })).status);
  assert.deepEqual(statuses, [...Array(10).fill(401), 429, 429]);
});

test("the sign-in page opens in a browser, names the app and escapes what the app says", async () => {
  const claude = await submitPage(authorizeUrl(CLAUDE, "x".repeat(43)), { decision: "deny" });
  assert.equal(claude.shown.status, 200);
  assert.match(claude.html, /Let Claude use your Nexus tools/);
  assert.match(claude.html, /Published by <b>claude\.ai<\/b>/);
  assert.match(claude.shown.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  const chatgpt = await submitPage(authorizeUrl(CHATGPT, "x".repeat(43)), { decision: "deny" });
  assert.match(chatgpt.html, /Let ChatGPT &#60;b&#62; use/);
});

test("Claude's sign-in works end to end, refreshes, and every tool answers", async () => {
  const tokens = await signIn(CLAUDE);
  assert.ok(tokens.refresh_token);
  const refreshed = await (await post("/oauth/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: CLAUDE.id }))).json();
  assert.ok(refreshed.access_token && refreshed.refresh_token !== tokens.refresh_token);

  const [{ id: owner }] = await sql("SELECT id FROM users WHERE email = ?", OWNER);
  const [{ id: other }] = await sql("SELECT id FROM users WHERE email = ?", "stranger@example.com");
  await sql("INSERT INTO documents (id, source, user_id) VALUES ('doc-owner', 'upload', ?), ('doc-other', 'upload', ?)", owner, other);
  await sql("INSERT INTO artifacts (id, conversation_id, type, title, content, user_id) VALUES ('theirs', 'c', 'code', 'theirs', 'secret', ?)", other);

  const client = await connect(refreshed.access_token);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS);
  for (const t of tools) {
    assert.ok(t.title && t.description && t.outputSchema, t.name);
    assert.equal(t.annotations.readOnlyHint, t.name !== "create_artifact", t.name);
    assert.equal(typeof t.annotations.openWorldHint, "boolean", t.name);
  }
  const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { error: !!r.isError, text: r.content[0].text, data: r.structuredContent }; };

  const search = async (query) => { const r = await call("web_search", { query }); return r.error ? `error: ${r.text}` : r.data.result; };
  assert.match(await search("cats"), /^error: Web search is not set up/);
  await post("/__test/tavily", "tvly-wrong");
  assert.match(await search("cats"), /^error: The search service rejected the TAVILY_API_KEY secret/);
  await post("/__test/tavily", "tvly-test\n");
  assert.equal(await search("cats"), '1. About cats\nhttps://r.example/1\none two {"search_depth":"basic","max_results":8}\n\n2. https://r.example/2\nhttps://r.example/2\n');
  assert.equal(await search("nothing"), "No results found.");
  assert.equal((await search("long")).length, 8000);
  for (const [query, why] of [["429", /Too many searches/], ["432", /used up/], ["433", /used up/], ["500", /returned an error/], ["garbled", /returned an error/], ["offline", /did not answer/]]) {
    const text = await search(query);
    assert.match(text, why, query); assert.ok(text.startsWith("error: ") && !/upstream|tvly/.test(text), query);
  }
  assert.equal((await call("browser_navigate", { url: "https://example.com/" })).text, "# page https://example.com/");
  assert.equal((await call("browser_navigate", { url: "https://plain.example/" })).text, "plain text");
  assert.deepEqual(await call("browser_navigate", { url: "http://192.168.1.1/" }).then((r) => [r.error, r.text]), [true, "Private addresses are not allowed"]);

  assert.equal((await call("analyze_image", { image_url: "https://img.example/moved", question: "What is it?" })).text, "What is it?|data:image/png;base64,iVBORw0KGgo=");
  for (const [path, why] of [["inside", /not allowed/], ["page", /not a PNG/], ["huge.png", /larger than 5 MB/]]) {
    const r = await call("analyze_image", { image_url: `https://img.example/${path}`, question: "?" });
    assert.ok(r.error, path); assert.match(r.text, why);
  }

  assert.equal((await call("search_knowledge", { query: "x" })).text, "[1] owner passage");
  assert.equal((await call("translate", { text: "hello", target_lang: "es" })).text, "en>es:hello");
  assert.equal((await call("translate", { text: "salut", target_lang: "en", source_lang: "fr" })).text, "fr>en:salut");

  const saved = await call("create_artifact", { type: "code", title: "Hi", content: "print(1)", language: "python" });
  assert.equal((await call("get_artifact", { id: saved.data.id })).data.artifacts[0].content, "print(1)");
  assert.deepEqual((await call("get_artifact", {})).data.artifacts.map((a) => a.title), ["Hi"]);
  assert.equal((await call("get_artifact", { id: "theirs" })).error, true);

  const bad = await client.callTool({ name: "translate", arguments: { text: "" } }).then((r) => !!r.isError, () => true);
  assert.equal(bad, true);
  assert.equal((await client.listResources()).resources.length, 2);
  assert.match((await client.readResource({ uri: "mcp://resource/agents" })).contents[0].text, /"nexus"/);
  assert.equal((await client.getPrompt({ name: "research", arguments: { topic: "tea" } })).messages[0].content.text, "Research: tea");
  await client.close();
});

test("ChatGPT's sign-in works, and a client on the older SDK can use the tools", async () => {
  const { access_token } = await signIn(CHATGPT);
  const client = new ClientV1({ name: "old", version: "1" });
  await client.connect(new TransportV1(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${access_token}` } } }));
  assert.equal((await client.listTools()).tools.length, TOOLS.length);
  assert.equal((await client.callTool({ name: "translate", arguments: { text: "hi", target_lang: "de" } })).content[0].text, "en>de:hi");
  await client.close();
});

test("the official client discovers, registers and signs in by itself", async () => {
  let saved = {}, page;
  const provider = {
    redirectUrl: "http://localhost:3118/callback",
    clientMetadata: { client_name: "Local app", redirect_uris: ["http://localhost:3118/callback"], token_endpoint_auth_method: "none" },
    clientInformation: () => saved.client, saveClientInformation: (c) => { saved.client = c; },
    tokens: () => saved.tokens, saveTokens: (t) => { saved.tokens = t; },
    codeVerifier: () => saved.verifier, saveCodeVerifier: (v) => { saved.verifier = v; },
    redirectToAuthorization: (u) => { page = u; },
    saveDiscoveryState: (d) => { saved.discovery = d; }, discoveryState: () => saved.discovery,
  };
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider });
  await assert.rejects(new Client({ name: "t", version: "1" }).connect(transport), UnauthorizedError);
  const { html, res } = await submitPage(String(page), { email: OWNER, password: PASSWORD });
  assert.match(html, /an app on this computer/);
  await transport.finishAuth(new URL(res.headers.get("Location")).searchParams);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { authProvider: provider }));
  assert.equal((await client.listTools()).tools.length, TOOLS.length);
  await client.close();
});

test("the setup link lets only its holder claim an allowed email, once", async () => {
  const CODE = "0123456789abcdef0123456789abcdef", NEW = "new@example.com", PW = `quote " and \\ slash`;
  const open = (code, body, from) => body
    ? post(`/setup?code=${code}`, new URLSearchParams(body), { "Content-Type": "application/x-www-form-urlencoded", ...(from ? { "X-Test-IP": from } : {}) })
    : fetch(`${base}/setup?code=${code}`, { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html", "X-Test-IP": from } });
  const good = { email: NEW, password: PW, repeat: PW };
  await allow(`${OWNER},${NEW}`);
  assert.equal((await open("", good)).status, 404, "off while no code is set");
  await post("/__test/code", "short");
  assert.equal((await open("short", good)).status, 404, "a short code stays off");
  await post("/__test/code", CODE);
  assert.equal((await open("wrong", good)).status, 404);
  assert.equal((await post("/api/auth/register", JSON.stringify({ email: "New@example.com", password: PASSWORD }))).status, 403);

  const shown = await open(CODE, null, "198.18.1.1");
  assert.equal(shown.status, 200);
  const html = await shown.text();
  assert.match(html, /Choose your Nexus password/);
  assert.match(html, /value="new@example\.com"/);
  assert.ok(!html.includes(OWNER), "an email that has an account is not offered");

  for (const bad of [{ ...good, email: "stranger2@example.com" }, { ...good, password: "short", repeat: "short" }, { ...good, repeat: "something else" }]) assert.equal((await open(CODE, bad)).status, 400);
  assert.equal((await open(CODE, good)).status, 201);
  assert.equal((await post("/api/auth/login", JSON.stringify({ email: NEW, password: PW }))).status, 200);
  const again = await open(CODE, { ...good, password: "another password", repeat: "another password" });
  assert.match(await again.text(), /already set up/);
  assert.equal((await post("/api/auth/login", JSON.stringify({ email: NEW, password: "another password" }))).status, 401);

  const guesses = [];
  for (let i = 0; i < 11; i++) guesses.push((await open("guess" + i, null, "198.18.2.2")).status);
  assert.deepEqual(guesses, [...Array(10).fill(404), 429]);
  await allow(OWNER);
});

test("taking an account off the list cuts off tokens it already has", async () => {
  const { access_token } = await signIn(CLAUDE);
  assert.equal((await rpc(access_token)).status, 200);
  await allow("someone-else@example.com");
  assert.equal((await rpc(access_token)).status, 401);
  await allow(OWNER);
});

test("one user cannot run the tools without limit", async () => {
  const { access_token } = await signIn(CLAUDE);
  const statuses = new Set();
  for (let i = 0; i < 130 && !statuses.has(429); i++) statuses.add((await rpc(access_token)).status);
  assert.deepEqual([...statuses], [200, 429]);
});
