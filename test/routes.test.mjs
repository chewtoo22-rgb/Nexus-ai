// Route tests for the restored /api/auth, /api/connectors, /api/plugins, /api/sandbox, code/tools/browser routes, input limits and error mapping.
// Bundles src/index.ts with esbuild (already installed as a wrangler dependency), stubs the
// Workers-only packages (Durable Object base classes, Sandbox, MCP, voice), and drives the real
// Worker fetch handler with an in-memory D1 (node:sqlite, built from migrations/) and KV.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const STUBBED = /^(agents|agents\/.*|@cloudflare\/sandbox|@cloudflare\/voice|@cloudflare\/workers-oauth-provider|@modelcontextprotocol\/.*|workers-ai-provider|cloudflare:.*)$/;
// Names each stubbed package must export, read from the import statements in src/.
function importedNames(pkg) {
  const names = new Set();
  for (const f of readdirSync("src").filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(join("src", f), "utf8");
    const re = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"([^"]+)"/g;
    for (const m of text.matchAll(re)) {
      if (m[2] !== pkg) continue;
      for (const part of m[1].split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
        if (name) names.add(name);
      }
    }
  }
  return names;
}

// Fake Sandbox: records calls so tests can assert the normalized path and per-user key.
const sandboxStub = `
export const sandboxCalls = (globalThis.__sandboxCalls = []);
export function getSandbox(_ns, id) {
  return {
    exec: async (command, options) => { sandboxCalls.push({ op: "exec", id, command, options }); return { stdout: "ok", stderr: "", exitCode: 0 }; },
    writeFile: async (path, content) => { sandboxCalls.push({ op: "write", id, path, content }); return { success: true }; },
    readFile: async (path) => { sandboxCalls.push({ op: "read", id, path }); if (globalThis.__readFileImpl) return globalThis.__readFileImpl(path); return { success: true, path, content: "hello", encoding: "utf-8" }; },
    createCodeContext: async (opts) => ({ id: "ctx", ...opts }),
    runCode: async (code, opts) => { sandboxCalls.push({ op: "runCode", id, code, language: opts?.context?.language }); return { logs: { stdout: ["ran"], stderr: [] }, results: [] }; },
  };
}
`;

function stubSource(pkg) {
  const names = importedNames(pkg);
  // Mixins like withVoice(Agent) get their base class back; other helpers return a no-op.
  let out = "class Stub {}\nconst fn = (base) => (typeof base === 'function' ? base : () => ({}));\n";
  if (pkg === "@cloudflare/sandbox") { out += sandboxStub; names.delete("getSandbox"); }
  for (const n of names) out += /^[A-Z]/.test(n) ? `export class ${n} extends Stub {}\n` : `export const ${n} = fn;\n`;
  return out + "export default {};\n";
}

let worker;
before(async () => {
  const out = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins: [{
      name: "stub-workers-packages",
      setup(b) {
        b.onResolve({ filter: STUBBED }, (args) => ({ path: args.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubSource(args.path), loader: "js" }));
      },
    }],
  });
  const dir = mkdtempSync(join(tmpdir(), "nexus-routes-"));
  const file = join(dir, "worker.mjs");
  writeFileSync(file, out.outputFiles[0].text);
  worker = (await import(pathToFileURL(file).href)).default;
});

// The production database is built by `wrangler d1 migrations apply`, so tests run on the
// migrations applied in order (the last test checks that schema.sql describes the same tables).
function migratedDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").filter((x) => x.endsWith(".sql")).sort()) db.exec(readFileSync(join("migrations", f), "utf8"));
  return db;
}

function makeD1() {
  const db = migratedDb();
  const stmt = (sql, params = []) => ({
    bind: (...p) => stmt(sql, p),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => { const r = db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (sql) => stmt(sql), raw: db };
}

function makeKV() {
  const m = new Map();
  return {
    get: async (k) => (m.has(k) ? m.get(k) : null),
    put: async (k, v) => { m.set(k, String(v)); },
    delete: async (k) => { m.delete(k); },
  };
}

function makeBrowser() {
  const calls = [];
  return { calls, quickAction: async (kind, opts) => { calls.push({ kind, url: opts?.url }); // Same shapes as the real binding: markdown is a JSON envelope { success, result }; screenshot is image bytes.
    return kind === "markdown" ? Response.json({ success: true, result: "# page" }) : new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } }); } };
}

function makeEnv() { return { DB: makeD1(), SESSIONS: makeKV(), CACHE: makeKV(), SANDBOX: {}, BROWSER: makeBrowser() }; }

let ipCounter = 0;
async function call(env, method, path, { body, token, ip } = {}) {
  const headers = { "CF-Connecting-IP": ip ?? `203.0.113.${++ipCounter % 250}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://nexus.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, {});
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

/** Registers through the public route, then puts the email on the owner's allow list (an email already on it can't be registered there). */
async function register(env, email, { allow = true } = {}) {
  const r = await call(env, "POST", "/api/auth/register", { body: { email, password: "correct horse battery" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  if (allow) env.MCP_ALLOWED_EMAILS = [env.MCP_ALLOWED_EMAILS, email].filter(Boolean).join(",");
  return r.data;
}

test("register, login, me, logout round trip", async () => {
  const env = makeEnv();
  const reg = await register(env, "Alice@Example.com", { allow: false });
  assert.equal(reg.email, "alice@example.com");
  assert.ok(reg.token.length >= 32);
  const row = env.DB.raw.prepare("SELECT password_hash FROM users WHERE email = ?").get("alice@example.com");
  assert.match(row.password_hash, /^pbkdf2:100000:/);

  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "alice@example.com", password: "correct horse battery" } })).status, 409);
  assert.equal((await call(env, "POST", "/api/auth/login", { body: { email: "alice@example.com", password: "wrong password!!" } })).status, 401);
  assert.equal((await call(env, "POST", "/api/auth/login", { body: { email: "nobody@example.com", password: "whatever12345" } })).status, 401);
  assert.equal((await call(env, "POST", "/api/auth/login", { body: { email: ["x"], password: { a: 1 } } })).status, 401);

  const login = await call(env, "POST", "/api/auth/login", { body: { email: "ALICE@example.com", password: "correct horse battery" } });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("Cache-Control"), "no-store");

  assert.equal((await call(env, "GET", "/api/auth/me")).status, 401);
  const me = await call(env, "GET", "/api/auth/me", { token: login.data.token });
  assert.equal(me.status, 200);
  assert.equal(me.data.userId, reg.userId);

  assert.equal((await call(env, "POST", "/api/auth/logout", { token: login.data.token })).status, 200);
  assert.equal((await call(env, "GET", "/api/auth/me", { token: login.data.token })).status, 401);
  // The registration session is independent and still valid.
  assert.equal((await call(env, "GET", "/api/auth/me", { token: reg.token })).status, 200);
});

test("register validates input", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "bad", password: "correct horse battery" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "a@b.co", password: "short" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/auth/register", { body: { email: "a@b.co" } })).status, 400);
});

test("login is rate limited per IP", async () => {
  const env = makeEnv();
  const statuses = [];
  for (let i = 0; i < 12; i++) statuses.push((await call(env, "POST", "/api/auth/login", { ip: "198.51.100.7", body: { email: "x@example.com", password: "guess-number-" + i } })).status);
  assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
  assert.equal(statuses[10], 429);
  // A different IP is unaffected.
  assert.equal((await call(env, "POST", "/api/auth/login", { ip: "198.51.100.8", body: { email: "x@example.com", password: "guess-number-x" } })).status, 401);
});

// Every route that spends quota or holds data, with a body that would get past input checks.
const GATED = [
  ["POST", "/api/chat", { message: "hi" }], ["POST", "/api/chat", { message: "hi", stream: true }], ["POST", "/api/chat", {}],
  ["POST", "/api/tools/execute", { tool: "web_search", args: { query: "x" } }], ["POST", "/api/code/run", { code: "print(1)" }], ["POST", "/api/sandbox/exec", { command: "ls" }],
  ["POST", "/api/browser/markdown", { url: "https://example.com" }], ["POST", "/api/browser/screenshot", { url: "https://example.com" }],
  ["POST", "/api/search", { query: "x" }], ["POST", "/api/ai-search", { query: "x" }], ["POST", "/api/ingest", { text: "x" }],
  ["GET", "/api/documents"], ["GET", "/api/stats"], ["GET", "/api/projects"], ["GET", "/api/missions"], ["GET", "/api/conversations"], ["GET", "/api/artifacts"], ["GET", "/api/images/x.png"], ["GET", "/api/plugins"], ["GET", "/api/connectors"],
];
const upgrade = (env, path, token) => worker.fetch(new Request(`https://nexus.test${path}`, { headers: { Upgrade: "websocket", "CF-Connecting-IP": "203.0.113.252", ...(token ? { Authorization: `Bearer ${token}` } : {}) } }), env, {});

/** An env that counts every call that would cost the owner something. */
function meteredEnv() {
  const env = makeEnv();
  env.spent = [];
  const agents = { idFromName: (n) => n, get: () => ({ fetch: async () => { env.spent.push("agent"); return new Response("agent"); } }) };
  for (const b of ["NEXUS_AGENT", "BUILDER_AGENT", "RESEARCHER_AGENT", "CREATIVE_AGENT", "ANALYST_AGENT", "VOICE_AGENT"]) env[b] = agents;
  env.AI = { run: async (model) => { env.spent.push(`ai ${model}`); return { response: "hello from the model" }; } };
  return env;
}

test("chat and every other costly route are closed without a login, and to accounts the owner did not allow", async () => {
  for (const list of [undefined, "", "owner@example.com"]) {
    const env = meteredEnv();
    const stranger = await register(env, "stranger@example.com", { allow: false });
    env.MCP_ALLOWED_EMAILS = list;
    globalThis.__sandboxCalls.length = 0;
    for (const [method, path, body] of GATED) {
      assert.equal((await call(env, method, path, { body })).status, 401, `signed out: ${method} ${path}`);
      assert.equal((await call(env, method, path, { body, token: "x".repeat(72) })).status, 401, `made-up token: ${method} ${path}`);
      assert.equal((await call(env, method, path, { body, token: stranger.token })).status, 403, `stranger: ${method} ${path}`);
    }
    for (const path of ["/voice", "/api/agent/nexus", "/api/agent/builder?id=x"]) {
      assert.equal((await upgrade(env, path)).status, 401, `signed out: ${path}`);
      assert.equal((await upgrade(env, path, stranger.token)).status, 403, `stranger: ${path}`);
      assert.equal((await upgrade(env, `${path}${path.includes("?") ? "&" : "?"}token=${stranger.token}`)).status, 403, `stranger, token in address: ${path}`);
    }
    assert.deepEqual(env.spent, []);
    assert.equal(env.BROWSER.calls.length, 0);
    assert.equal(globalThis.__sandboxCalls.length, 0);
    // What stays open: status, the model list, and the account's own session.
    for (const path of ["/api/health", "/api/models"]) assert.equal((await call(env, "GET", path)).status, 200, path);
    assert.equal((await call(env, "GET", "/api/auth/me", { token: stranger.token })).status, 200);
    assert.equal((await call(env, "POST", "/api/auth/logout", { token: stranger.token })).status, 200);
  }
});

test("an allowed account can chat until it signs out or comes off the list", async () => {
  const env = meteredEnv();
  await register(env, "Owner@Example.com");
  const login = async () => (await call(env, "POST", "/api/auth/login", { body: { email: "owner@example.com", password: "correct horse battery" } })).data.token;
  const chat = (token, stream = true) => call(env, "POST", "/api/chat", { token, body: { message: "hi", stream } });
  const token = await login();
  const streamed = await chat(token);
  assert.equal(streamed.status, 200);
  assert.match(streamed.headers.get("Content-Type"), /event-stream/);
  assert.match(streamed.data, /hello from the model/);
  assert.equal((await chat(token, false)).data, "agent");
  for (const path of ["/voice", "/api/agent/nexus"]) assert.equal((await upgrade(env, path, token)).status, 200, path);

  assert.equal((await call(env, "POST", "/api/auth/logout", { token })).status, 200);
  assert.equal((await chat(token)).status, 401);
  const again = await login();
  assert.equal((await chat(again)).status, 200);
  env.MCP_ALLOWED_EMAILS = "someone-else@example.com";
  assert.equal((await chat(again)).status, 403);
});

test("connectors are scoped to the installing user", async () => {
  const env = makeEnv();
  const a = await register(env, "a@example.com");
  const b = await register(env, "b@example.com");
  assert.equal((await call(env, "GET", "/api/connectors")).status, 401);
  assert.ok((await call(env, "GET", "/api/connectors", { token: a.token })).data.length > 0);

  const inst = await call(env, "POST", "/api/connectors/install", { token: a.token, body: { connectorId: "github" } });
  assert.equal(inst.status, 201);
  assert.equal(env.DB.raw.prepare("SELECT user_id FROM mcp_connections WHERE id = ?").get(inst.data.id).user_id, a.userId);
  assert.equal((await call(env, "POST", "/api/connectors/install", { token: a.token, body: { connectorId: "nope" } })).status, 404);

  assert.equal((await call(env, "GET", "/api/connectors/installed", { token: a.token })).data.length, 1);
  assert.equal((await call(env, "GET", "/api/connectors/installed", { token: b.token })).data.length, 0);
  assert.equal((await call(env, "GET", `/api/connectors/${inst.data.id}`, { token: a.token })).status, 200);
  assert.equal((await call(env, "GET", `/api/connectors/${inst.data.id}`, { token: b.token })).status, 404);
  assert.equal((await call(env, "GET", "/api/connectors/github", { token: b.token })).data.id, "github");

  assert.equal((await call(env, "DELETE", `/api/connectors/${inst.data.id}`)).status, 401);
  assert.equal((await call(env, "DELETE", `/api/connectors/${inst.data.id}`, { token: b.token })).status, 404);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM mcp_connections").get().n, 1);
  assert.equal((await call(env, "DELETE", `/api/connectors/${inst.data.id}`, { token: a.token })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM mcp_connections").get().n, 0);
});

test("plugins are scoped per user and built-ins are read-only", async () => {
  const env = makeEnv();
  const a = await register(env, "pa@example.com");
  const b = await register(env, "pb@example.com");
  // Legacy global row (NULL user_id) must not leak to anyone.
  env.DB.raw.prepare("INSERT INTO plugins (id, name, tools) VALUES ('legacy', 'Legacy', '[]')").run();

  const builtinCount = (await call(env, "GET", "/api/plugins", { token: a.token })).data.length;
  assert.ok(builtinCount > 0);
  assert.ok(!(await call(env, "GET", "/api/plugins", { token: a.token })).data.some((p) => p.id === "legacy"));

  assert.equal((await call(env, "POST", "/api/plugins", { token: a.token, body: { name: "", tools: [] } })).status, 400);
  assert.equal((await call(env, "POST", "/api/plugins", { token: a.token, body: { name: "x", tools: [{ name: "bad name!" }] } })).status, 400);
  const created = await call(env, "POST", "/api/plugins", { token: a.token, body: { name: "Mine", description: "d", icon: "*", tools: [{ name: "web_search", handler: "web_search" }] } });
  assert.equal(created.status, 201);
  const id = created.data.id;
  assert.equal(env.DB.raw.prepare("SELECT user_id FROM plugins WHERE id = ?").get(id).user_id, a.userId);

  assert.equal((await call(env, "GET", "/api/plugins", { token: a.token })).data.length, builtinCount + 1);
  assert.equal((await call(env, "GET", "/api/plugins", { token: b.token })).data.length, builtinCount);

  assert.equal((await call(env, "PATCH", `/api/plugins/${id}`, { token: b.token, body: { enabled: false } })).status, 404);
  assert.equal((await call(env, "PATCH", `/api/plugins/${id}`, { token: a.token, body: { enabled: "no" } })).status, 400);
  assert.equal((await call(env, "PATCH", `/api/plugins/${id}`, { token: a.token, body: { enabled: false } })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT enabled FROM plugins WHERE id = ?").get(id).enabled, 0);
  assert.equal((await call(env, "PATCH", "/api/plugins/builtin-0", { token: a.token, body: { enabled: false } })).status, 403);
  assert.equal((await call(env, "PATCH", "/api/plugins/legacy", { token: a.token, body: { enabled: false } })).status, 404);
  assert.equal((await call(env, "DELETE", "/api/plugins/legacy", { token: a.token })).status, 404);

  assert.equal((await call(env, "DELETE", `/api/plugins/${id}`, { token: b.token })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/plugins/${id}`, { token: a.token })).status, 200);
  assert.equal(env.DB.raw.prepare("SELECT COUNT(*) AS n FROM plugins WHERE id = ?").get(id).n, 0);
});

test("sandbox read/write reject path traversal and stay keyed to the user", async () => {
  const env = makeEnv();
  const a = await register(env, "sa@example.com");
  const calls = globalThis.__sandboxCalls;
  calls.length = 0;
  assert.equal((await call(env, "POST", "/api/sandbox/read", { body: { path: "notes.txt" } })).status, 401);
  for (const bad of ["../etc/passwd", "/etc/passwd", "/workspace/../etc/passwd", "a/../../b", "/workspacex/f", "a\\..\\b", "a\u0000b", "/workspace", "", 42]) {
    const r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: bad } });
    assert.equal(r.status, 400, `read ${JSON.stringify(bad)} -> ${r.status}`);
    const w = await call(env, "POST", "/api/sandbox/write", { token: a.token, body: { path: bad, content: "x" } });
    assert.equal(w.status, 400, `write ${JSON.stringify(bad)} -> ${w.status}`);
  }
  assert.equal(calls.length, 0, "no sandbox call for rejected paths");

  const w = await call(env, "POST", "/api/sandbox/write", { token: a.token, body: { path: "dir/./notes.txt", content: "hi" } });
  assert.equal(w.status, 200);
  assert.deepEqual(calls.at(-1), { op: "write", id: a.userId, path: "/workspace/dir/notes.txt", content: "hi" });
  const r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: "/workspace/dir/notes.txt" } });
  assert.equal(r.status, 200);
  assert.equal(r.data.content, "hello");
  assert.equal(calls.at(-1).path, "/workspace/dir/notes.txt");
  assert.equal((await call(env, "POST", "/api/sandbox/write", { token: a.token, body: { path: "f", content: { not: "string" } } })).status, 400);

  const e = await call(env, "POST", "/api/sandbox/exec", { token: a.token, body: { command: "echo", args: ["a b", "it's; rm -rf /"] } });
  assert.equal(e.status, 200);
  assert.equal(calls.at(-1).command, "echo 'a b' 'it'\\''s; rm -rf /'");
  assert.equal(calls.at(-1).id, a.userId);
  assert.equal((await call(env, "POST", "/api/sandbox/exec", { token: a.token, body: { command: "ls", args: [1] } })).status, 400);
});

test("project delete is owner-only", async () => {
  const env = makeEnv();
  const a = await register(env, "da@example.com");
  const b = await register(env, "db@example.com");
  const p = await call(env, "POST", "/api/projects", { token: a.token, body: { name: "P" } });
  assert.equal((await call(env, "DELETE", `/api/projects/${p.data.id}`, { token: b.token })).status, 404);
  assert.equal((await call(env, "DELETE", `/api/projects/${p.data.id}`, { token: a.token })).status, 200);
  assert.equal((await call(env, "DELETE", `/api/projects/${p.data.id}`, { token: a.token })).status, 404);
});

test("register race on the same email answers 409, not a SQL error", async () => {
  const env = makeEnv();
  await register(env, "race@example.com", { allow: false });
  // Simulate a second request that passed registerUser's lookup before the first one inserted.
  const prepare = env.DB.prepare;
  env.DB.prepare = (sql) => (/^SELECT id FROM users WHERE email/.test(sql) ? { bind: () => ({ first: async () => null }) } : prepare(sql));
  const r = await call(env, "POST", "/api/auth/register", { body: { email: "race@example.com", password: "correct horse battery" } });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.doesNotMatch(JSON.stringify(r.data), /UNIQUE|constraint/i);
});

test("code, tools and browser routes need a token and validate input", async () => {
  const env = makeEnv();
  const a = await register(env, "ct@example.com");
  const calls = globalThis.__sandboxCalls;
  for (const [path, body] of [["/api/code/run", { code: "print(1)" }], ["/api/tools/execute", { tool: "web_search", args: { query: "x" } }], ["/api/browser/markdown", { url: "https://example.com" }], ["/api/browser/screenshot", { url: "https://example.com" }]]) {
    assert.equal((await call(env, "POST", path, { body })).status, 401, path);
  }
  assert.equal(env.BROWSER.calls.length, 0);

  assert.equal((await call(env, "POST", "/api/code/run", { token: a.token, body: {} })).status, 400);
  assert.equal((await call(env, "POST", "/api/code/run", { token: a.token, body: { code: "x", language: "ruby" } })).status, 400);
  assert.equal((await call(env, "POST", "/api/code/run", { token: a.token, body: { code: "x".repeat(100_001) } })).status, 400);
  calls.length = 0;
  const run = await call(env, "POST", "/api/code/run", { token: a.token, body: { code: "print(1)", language: "python" } });
  assert.equal(run.status, 200);
  assert.deepEqual(calls.at(-1), { op: "runCode", id: a.userId, code: "print(1)", language: "python" });

  assert.equal((await call(env, "POST", "/api/tools/execute", { token: a.token, body: {} })).status, 400);
  const t = await call(env, "POST", "/api/tools/execute", { token: a.token, body: { tool: "run_code", args: { code: "1+1", language: "javascript" } } });
  assert.equal(t.status, 200);
  assert.equal(calls.at(-1).id, a.userId, "tools/execute runs code as the caller");
  assert.equal((await call(env, "POST", "/api/tools/execute", { token: a.token, body: { tool: "browser_navigate", args: { url: "http://127.0.0.1/admin" } } })).status, 400);

  for (const bad of ["http://169.254.169.254/latest/meta-data", "http://10.0.0.1/", "http://[::1]/", "file:///etc/passwd", "http://localhost:8787/", 7]) {
    assert.equal((await call(env, "POST", "/api/browser/markdown", { token: a.token, body: { url: bad } })).status, 400, String(bad));
    assert.equal((await call(env, "POST", "/api/browser/screenshot", { token: a.token, body: { url: bad } })).status, 400, String(bad));
  }
  assert.equal(env.BROWSER.calls.length, 0, "no browser call for rejected URLs");
  const md = await call(env, "POST", "/api/browser/markdown", { token: a.token, body: { url: "https://example.com/page" } });
  assert.equal(md.status, 200);
  assert.equal(md.data, "# page");
  assert.deepEqual(env.BROWSER.calls.at(-1), { kind: "markdown", url: "https://example.com/page" });
});

test("text fields, step counts, tool args and ingest bodies are size-limited", async () => {
  const env = makeEnv();
  const puts = [];
  env.BUCKET = { put: async (key, value) => { puts.push(key); } };
  env.DOC_QUEUE = { send: async () => {} };
  const a = await register(env, "lim@example.com");
  const post = (path, body) => call(env, "POST", path, { token: a.token, body });
  assert.equal((await post("/api/projects", { name: "P", description: "d".repeat(2001) })).status, 400);
  assert.equal((await post("/api/projects", { name: { not: "a string" } })).status, 400, "object name is a 400, not a D1 type error");
  assert.equal((await post("/api/projects", { name: "P", description: "ok", systemPrompt: "s" })).status, 200);
  assert.equal((await post("/api/conversations", { title: "t".repeat(201) })).status, 400);
  assert.equal((await post("/api/conversations", { title: "Mine" })).status, 200);
  assert.equal((await post("/api/missions", { goal: "g".repeat(2001) })).status, 400);
  const tooMany = Array.from({ length: 51 }, (_, i) => ({ task: `t${i}` }));
  assert.equal((await post("/api/missions", { goal: "g", steps: tooMany })).status, 400);
  // One oversized step rejects the whole request before the mission row is written.
  assert.equal((await post("/api/missions", { goal: "half", steps: [{ task: "ok" }, { task: "x".repeat(8001) }] })).status, 400);
  assert.equal((await call(env, "GET", "/api/missions", { token: a.token })).data.length, 0, "no half-created mission");
  const m = await post("/api/missions", { goal: "g", steps: [{ task: "one" }] });
  assert.equal(m.status, 201);
  assert.equal((await post(`/api/missions/${m.data.id}/steps`, { task: "neg", index: -5 })).status, 400);
  const dup = await post(`/api/missions/${m.data.id}/steps`, { task: "dup", index: 0 });
  assert.equal(dup.status, 409, JSON.stringify(dup.data));
  assert.doesNotMatch(JSON.stringify(dup.data), /D1|UNIQUE|constraint/i);
  assert.equal((await post(`/api/missions/${m.data.id}/steps`, { task: "two" })).status, 201);
  assert.equal((await post("/api/ingest", { text: "x".repeat(900_001) })).status, 413);
  assert.equal((await post("/api/ingest", { text: { a: 1 } })).status, 400);
  assert.equal((await post("/api/ingest", { text: "hello", title: "t".repeat(201) })).status, 400);
  assert.equal((await post("/api/ingest", { text: "hello" })).status, 200);
  assert.equal((await post("/api/tools/execute", { tool: "web_search", args: "not an object" })).status, 400);
  assert.equal((await post("/api/tools/execute", { tool: "run_code", args: { code: "x".repeat(100_001) } })).status, 413);
  assert.equal((await post("/api/browser/markdown", { url: "https://example.com/" + "a".repeat(2048) })).status, 400);
  for (const body of [null, [], 7, "str"]) assert.equal((await post("/api/projects", body)).status, 400, `body ${JSON.stringify(body)}`);
});

test("uploads: bad bodies are 400 and file names are reduced to one safe segment", async () => {
  const env = makeEnv();
  const puts = [];
  env.BUCKET = { put: async (key) => { puts.push(key); } };
  env.DOC_QUEUE = { send: async () => {} };
  const a = await register(env, "up@example.com");
  const raw = (body, type) => worker.fetch(new Request("https://nexus.test/api/documents", { method: "POST", headers: { Authorization: `Bearer ${a.token}`, "Content-Type": type, "CF-Connecting-IP": "203.0.113.250" }, body }), env, {});
  assert.equal((await raw(JSON.stringify({ file: "x" }), "application/json")).status, 400);
  const fd = new FormData();
  fd.append("file", new File(["hi"], "../../evil name?.txt"));
  const r = await worker.fetch(new Request("https://nexus.test/api/documents", { method: "POST", headers: { Authorization: `Bearer ${a.token}`, "CF-Connecting-IP": "203.0.113.251" }, body: fd }), env, {});
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(puts.at(-1), /^documents\/[0-9a-f-]{36}\/evil name_\.txt$/);
  const textOnly = new FormData();
  textOnly.append("file", "just a string");
  assert.equal((await worker.fetch(new Request("https://nexus.test/api/documents", { method: "POST", headers: { Authorization: `Bearer ${a.token}`, "CF-Connecting-IP": "203.0.113.252" }, body: textOnly }), env, {})).status, 400);
});

test("internal errors are a generic 500; prototype keys are not agents", async () => {
  const env = makeEnv();
  const a = await register(env, "err@example.com");
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args.map(String).join(" "));
  try {
    const prepare = env.DB.prepare;
    env.DB.prepare = (sql) => (/FROM projects/.test(sql) ? (() => { throw new Error("D1_ERROR: no such table: projects: SQLITE_ERROR"); })() : prepare(sql));
    const r = await call(env, "GET", "/api/projects", { token: a.token });
    assert.equal(r.status, 500);
    assert.deepEqual(r.data, { error: "Internal error" });
    assert.ok(logged.some((l) => l.includes("no such table")), "details are logged server-side");
  } finally { console.error = origError; }
  for (const path of ["/api/connectors/%E0%A4%A", "/api/plugins/%zz"]) {
    const r = await call(env, "DELETE", path, { token: a.token });
    assert.equal(r.status, 400, path);
  }
  for (const agent of ["hasOwnProperty", "constructor", "__proto__", "toString"]) {
    const c = await call(env, "POST", "/api/chat", { token: a.token, body: { message: "hi", agent } });
    assert.equal(c.status, 400, agent);
    assert.deepEqual(c.data, { error: "Unknown agent" });
    const ws = await worker.fetch(new Request(`https://nexus.test/api/agent/${agent}`, { headers: { Upgrade: "websocket", Authorization: `Bearer ${a.token}`, "CF-Connecting-IP": "203.0.113.253" } }), env, {});
    assert.equal(ws.status, 404, `ws ${agent}`);
  }
});

test("migrations build the same tables and columns as schema.sql", () => {
  const columns = (db) => Object.fromEntries(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
      .map(({ name }) => [name, db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name).sort()]),
  );
  const fromSchema = new DatabaseSync(":memory:");
  fromSchema.exec(readFileSync("schema.sql", "utf8"));
  assert.deepEqual(columns(migratedDb()), columns(fromSchema));
  for (const table of ["plugins", "mcp_connections", "missions", "projects", "conversations", "documents", "artifacts"]) {
    assert.ok(columns(migratedDb())[table].includes("user_id"), `${table}.user_id`);
  }
});

test("browser routes unwrap the markdown envelope and turn Browser Run errors into 502", async () => {
  const env = makeEnv();
  const a = await register(env, "br@example.com");
  const post = (path) => call(env, "POST", path, { token: a.token, body: { url: "https://example.com/" } });
  const replies = [];
  env.BROWSER.quickAction = async () => replies.shift();

  replies.push(Response.json({ success: true, result: "# Example Domain" }));
  let r = await post("/api/browser/markdown");
  assert.equal(r.status, 200);
  assert.equal(r.data, "# Example Domain");
  assert.match(r.headers.get("Content-Type"), /^text\/markdown/);

  replies.push(Response.json({ success: false, errors: [{ message: "net::ERR_NAME_NOT_RESOLVED" }] }));
  r = await post("/api/browser/markdown");
  assert.equal(r.status, 502);
  assert.deepEqual(r.data, { error: "Browser request failed" });

  replies.push(Response.json({ success: false, errors: [{ message: "timeout" }] }, { status: 422 }));
  r = await post("/api/browser/screenshot");
  assert.equal(r.status, 502, "an error JSON must not be served as a 200 image/png");

  replies.push(new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/jpeg" } }));
  r = await post("/api/browser/screenshot");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("Content-Type"), "image/jpeg");
});

test("sandbox SDK 4xx errors keep their status; 5xx statuses from libraries stay a generic 500", async () => {
  const env = makeEnv();
  const a = await register(env, "sx@example.com");
  const sandboxError = (httpStatus, message) => Object.assign(new Error(message), { httpStatus });
  // getSandbox is the test stub; patch readFile for this test only.
  const origRead = globalThis.__readFileImpl;
  globalThis.__readFileImpl = async () => { throw sandboxError(404, "File not found: /workspace/missing.txt"); };
  const origError = console.error;
  console.error = () => {};
  try {
    let r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: "missing.txt" } });
    assert.equal(r.status, 404);
    assert.match(r.data.error, /File not found/);
    // What a SandboxError looks like after the Durable Object RPC hop: the httpStatus getter lives on the
    // SandboxError prototype and is lost; only own serializable fields (message, errorResponse) arrive.
    globalThis.__readFileImpl = async () => { throw Object.assign(new Error("File not found: /workspace/gone.txt"), { errorResponse: { code: "FILE_NOT_FOUND", message: "File not found: /workspace/gone.txt", httpStatus: 404 } }); };
    r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: "gone.txt" } });
    assert.equal(r.status, 404, "RPC-shaped sandbox error keeps its 4xx status");
    assert.match(r.data.error, /File not found/);
    globalThis.__readFileImpl = async () => { throw Object.assign(new Error("container at 10.9.9.9 crashed"), { errorResponse: { code: "INTERNAL_ERROR", httpStatus: 500 } }); };
    r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: "y.txt" } });
    assert.equal(r.status, 500);
    assert.deepEqual(r.data, { error: "Internal error" });
    globalThis.__readFileImpl = async () => { throw Object.assign(new Error("container exploded at 10.1.2.3"), { status: 503 }); };
    r = await call(env, "POST", "/api/sandbox/read", { token: a.token, body: { path: "x.txt" } });
    assert.equal(r.status, 500);
    assert.deepEqual(r.data, { error: "Internal error" });
  } finally { globalThis.__readFileImpl = origRead; console.error = origError; }
});

test("artifacts are readable only by the user who owns them", async () => {
  const env = makeEnv();
  const a = await register(env, "art-a@example.com");
  const b = await register(env, "art-b@example.com");
  const add = env.DB.raw.prepare("INSERT INTO artifacts (id, conversation_id, type, title, content, user_id) VALUES (?, 'c1', 'code', 't', 'x', ?)");
  add.run("mine", a.userId);
  add.run("legacy", null);
  assert.deepEqual((await call(env, "GET", "/api/artifacts", { token: a.token })).data.map((r) => r.id), ["mine"]);
  assert.deepEqual((await call(env, "GET", "/api/artifacts", { token: b.token })).data, []);
  assert.deepEqual((await call(env, "GET", "/api/artifacts?conversationId=c1", { token: b.token })).data, []);
  assert.equal((await call(env, "GET", "/api/artifacts/mine", { token: b.token })).status, 404);
  assert.equal((await call(env, "GET", "/api/artifacts/legacy", { token: a.token })).status, 404);
  assert.equal((await call(env, "GET", "/api/artifacts/mine", { token: a.token })).status, 200);
});
