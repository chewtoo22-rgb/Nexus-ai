import { NexusAgent, BuilderAgent, ResearcherAgent, CreativeAgent, AnalystAgent } from "./agents";
import { RAGWorkflow } from "./workflows";
import { NexusMCP } from "./mcp-server";
import { handleConnector, isConnectorPath, isAllowedEmail } from "./mcp-auth";
import { NexusVoiceAgent } from "./voice";
import { MODELS, AGENT_MODELS } from "./models";
import { executeTool, markdownFromQuickAction } from "./tool-executor";
import { runCodeTool } from "./code-exec";
import { streamChat, sseSend } from "./streaming";
import { CONNECTORS, getConnectorsByCategory, getConnector } from "./connectors";
import { listPlugins, installPlugin, togglePlugin, uninstallPlugin, validatePluginInput, isBuiltinPluginId, BUILTIN_PLUGINS } from "./plugins";
import { authenticateRequest, deleteSession, loginUser, registerUser, type Session } from "./auth";
import { checkRateLimit, getRateLimitHeaders } from "./rate-limit";
import { assertPublicHttpUrl, assertSafeObjectKey, assertSafeSandboxPath, SANDBOX_ROOT, parseJson } from "./security";
import { isAllowedChatModel } from "./models";
import { Sandbox } from "@cloudflare/sandbox";
import { createMission, getMission, listMissions, setMissionStatus, addMissionStep, setStepStatus, normalizeAgent, type MissionStatus } from "./missions";

export { NexusAgent, BuilderAgent, ResearcherAgent, CreativeAgent, AnalystAgent, RAGWorkflow, NexusMCP, NexusVoiceAgent, Sandbox };
export interface Env { AI: Ai; BROWSER: Fetcher; VECTORIZE: VectorizeIndex; DB: D1Database; BUCKET: R2Bucket; CACHE: KVNamespace; SESSIONS: KVNamespace; AI_SEARCH: any; NEXUS_AGENT: DurableObjectNamespace; BUILDER_AGENT: DurableObjectNamespace; RESEARCHER_AGENT: DurableObjectNamespace; CREATIVE_AGENT: DurableObjectNamespace; ANALYST_AGENT: DurableObjectNamespace; NEXUS_MCP: DurableObjectNamespace; OAUTH_KV: KVNamespace; MCP_LIMITER?: RateLimit; /** Secret: comma-separated emails of the Nexus accounts that may use the app and the MCP connector. Unset means nobody. */ MCP_ALLOWED_EMAILS?: string; /** Secret of 24 or more characters: opens /setup?code=..., where an allowed email gets its password. */ MCP_SETUP_CODE?: string; /** Secret: Tavily key for the web_search tool. Unset means web_search is off. */ TAVILY_API_KEY?: string; VOICE_AGENT: DurableObjectNamespace; SANDBOX: DurableObjectNamespace<Sandbox>; RAG_WORKFLOW: Workflow; DOC_QUEUE: Queue<any>; ASSETS: Fetcher; }
const AGENT_MAP = { nexus: "NEXUS_AGENT", sirius: "ANALYST_AGENT", ana: "BUILDER_AGENT", nova: "RESEARCHER_AGENT", creative: "CREATIVE_AGENT", builder: "BUILDER_AGENT", researcher: "RESEARCHER_AGENT", analyst: "ANALYST_AGENT" } as const;
const AGENT_PROMPTS: Record<string, string> = { nexus: "You are Nexus, a frontier-grade AI.", sirius: "You are Sirius, Mission Control and the primary orchestrator.", ana: "You are Ana, the autonomous Builder Agent.", nova: "You are Nova, the autonomous Research Agent.", creative: "You are the Creative Agent.", builder: "You are Ana, the autonomous Builder Agent.", researcher: "You are Nova, the autonomous Research Agent.", analyst: "You are Sirius, Mission Control and the primary orchestrator." };
const AUTH_PREFIXES = ["/api/chat", "/api/sandbox", "/api/code/", "/api/tools/execute", "/api/documents", "/api/ingest", "/api/plugins", "/api/connectors", "/api/auth/me", "/api/auth/logout", "/api/stats", "/api/missions", "/api/conversations", "/api/artifacts", "/api/images/", "/api/search", "/api/ai-search", "/api/projects", "/api/browser/"];
// Public by design: /api/health, /api/models, and the credential endpoints /api/auth/register and /api/auth/login.
function needsAuth(path: string, _method: string): boolean { return AUTH_PREFIXES.some((p) => path === p || path.startsWith(p)); }
/** Any account may use these: they spend nothing and only touch that account's own session. */
const OWN_ACCOUNT_ROUTES = ["/api/auth/me", "/api/auth/logout"];
/** Gate for everything that spends the owner's Cloudflare or search quota. Anyone can register, so a session alone is not enough: its email must be on the owner's MCP_ALLOWED_EMAILS list, checked on every request. An unset list allows nobody. */
async function accessDenied(request: Request, env: Env, path: string, rlH: Record<string, string>): Promise<Response | null> { const session = await authenticateRequest(request, env); if (!session) return json({ error: "Authentication required" }, 401, rlH); if (!OWN_ACCOUNT_ROUTES.includes(path) && !isAllowedEmail(env, session.email)) return json({ error: "This account is not allowed to use this app" }, 403, rlH); return null; }
const AUTH_RATE_LIMITED = ["/api/auth/register", "/api/auth/login"];
function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response { return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...extra } }); }
/** Errors thrown with a 4xx status (clientError, requireSession, auth/plugin validation) are meant for the client, and so are
 *  Sandbox SDK errors with a 4xx httpStatus (file not found, is a directory: caused by the caller's own path). A SandboxError's
 *  httpStatus is a prototype getter over errorResponse.httpStatus; after the Durable Object RPC hop only the own errorResponse
 *  field survives, so both are read.
 *  Anything else (D1, 5xx from any library, browser, TypeError) is internal: log it and answer a generic 500 without the raw text. */
function httpError(err: unknown): Response { const e = err as { status?: unknown; httpStatus?: unknown; errorResponse?: { httpStatus?: unknown } } | null; const sdk = e?.httpStatus ?? e?.errorResponse?.httpStatus; const status = typeof e?.status === "number" ? e.status : typeof sdk === "number" ? sdk : undefined; if (status !== undefined && status >= 400 && status < 500) return json({ error: err instanceof Error ? err.message : "Request failed" }, status); console.error("Unhandled API error:", err); return json({ error: "Internal error" }, 500); }
function badRequest(message: string, status = 400): Error { return Object.assign(new Error(message), { status }); }
/** Optional text field: undefined/null -> fallback; otherwise must be a string of at most max chars (trimmed). */
function textField(value: unknown, field: string, max: number, fallback = ""): string { if (value === undefined || value === null || value === "") return fallback; if (typeof value !== "string") throw badRequest(`${field} must be a string`); const v = value.trim(); if (v.length > max) throw badRequest(`${field} too long (max ${max} chars)`); return v || fallback; }
/** Own-property lookup so prototype keys ("constructor", "hasOwnProperty", "__proto__") are not agents. */
function agentBindingName(agent: unknown): (typeof AGENT_MAP)[keyof typeof AGENT_MAP] | undefined { return typeof agent === "string" && Object.hasOwn(AGENT_MAP, agent) ? AGENT_MAP[agent as keyof typeof AGENT_MAP] : undefined; }
const LIMITS = { title: 200, name: 200, description: 2000, systemPrompt: 8000, goal: 2000, task: 8000, steps: 50, ingestBytes: 900_000, toolArgsBytes: 100_000 } as const;
function requireSession(session: Session | null): Session { if (!session) throw Object.assign(new Error("Authentication required"), { status: 401 }); return session; }
function withUserHeader(request: Request, userId: string): Request { const headers = new Headers(request.headers); headers.set("X-Nexus-User-Id", userId); return new Request(request, { headers }); }
export default { async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> { const url = new URL(request.url); const path = url.pathname; /* the MCP connector and its OAuth sign-in do their own auth and limits (mcp-auth.ts) */ if (isConnectorPath(path)) return handleConnector(request, env, ctx); if (!path.startsWith("/api/") && !path.startsWith("/voice")) { if (env.ASSETS) return env.ASSETS.fetch(request); return new Response("Static assets not configured. Add assets.directory in wrangler.jsonc.", { status: 503 }); } const clientIP = request.headers.get("CF-Connecting-IP") || "unknown"; const rl = await checkRateLimit(env, clientIP); const rlH = getRateLimitHeaders(rl); if (!rl.allowed) return json({ error: "Rate limit exceeded", remaining: 0 }, 429, { "Retry-After": String(Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000))), ...rlH }); if (AUTH_RATE_LIMITED.includes(path)) { const arl = await checkRateLimit(env, clientIP, "auth"); if (!arl.allowed) return json({ error: "Too many authentication attempts", remaining: 0 }, 429, { "Retry-After": String(Math.max(1, Math.ceil((arl.resetAt - Date.now()) / 1000))), ...getRateLimitHeaders(arl) }); } if ((path === "/voice" && request.headers.get("Upgrade") === "websocket") || (path.startsWith("/api/agent/") && request.headers.get("Upgrade") === "websocket")) { const denied = await accessDenied(request, env, path, rlH); if (denied) return denied; } if (path === "/voice" && request.headers.get("Upgrade") === "websocket") return env.VOICE_AGENT.get(env.VOICE_AGENT.idFromName("default")).fetch(request); if (path.startsWith("/api/agent/") && request.headers.get("Upgrade") === "websocket") { const agentType = path.split("/")[3]; const bindingName = agentBindingName(agentType); if (!bindingName) return new Response("Unknown agent", { status: 404 }); const agentId = url.searchParams.get("id") || "default"; const wsUserId = (await authenticateRequest(request, env))!.userId; /* one agent DO per user: its state, history and memory are that user's alone */ return (env as any)[bindingName].get((env as any)[bindingName].idFromName(`user:${wsUserId}:${agentId}`)).fetch(withUserHeader(request, wsUserId)); } if (needsAuth(path, request.method)) { const denied = await accessDenied(request, env, path, rlH); if (denied) return denied; } const ok = (data: unknown, status = 200) => json(data, status, rlH); try { return await handleApi(request, env, path, url, ok, rlH); } catch (err) { const res = httpError(err); const headers = new Headers(res.headers); for (const [k, v] of Object.entries(rlH)) headers.set(k, v); return new Response(res.body, { status: res.status, headers }); } }, async queue(batch: MessageBatch<any>, env: Env): Promise<void> { for (const m of batch.messages) { try { await env.RAG_WORKFLOW.create({ params: m.body }); m.ack(); } catch (e) { console.error(e); m.retry(); } } } } satisfies ExportedHandler<Env>;

async function handleApi(request: Request, env: Env, path: string, url: URL, ok: (data: unknown, status?: number) => Response, rlH: Record<string, string>): Promise<Response> {
  const session = await authenticateRequest(request, env);
  if (path === "/api/health") return ok({ name: "nexus-ai", version: "3.0.2", status: "online", agents: ["sirius", "ana", "nova", "creative"], features: ["mcp-server", "streaming", "sandbox", "connectors", "plugins", "voice", "auth", "rate-limiting", "projects", "mission-control"], models: { chat: Object.values(MODELS.chat), vision: Object.values(MODELS.vision), imageGen: Object.values(MODELS.imageGen) }, connectors: CONNECTORS.length, plugins: BUILTIN_PLUGINS.length });
  if (path === "/api/chat" && request.method === "POST") { const body = await parseJson<{ message?: string; agent?: string; sessionId?: string; model?: string; images?: string[]; stream?: boolean }>(request); const message = String(body.message || "").trim(); if (!message) return ok({ error: "message required" }, 400); if (message.length > 8000) return ok({ error: "message too long" }, 400); const agentType = body.agent || "nexus"; const bindingName = agentBindingName(agentType); if (!bindingName) return ok({ error: "Unknown agent" }, 400); const modelKey = agentType === "sirius" ? "analyst" : agentType === "ana" ? "builder" : agentType === "nova" ? "researcher" : agentType; const selectedModel = (body.model && isAllowedChatModel(body.model) ? body.model : AGENT_MODELS[modelKey as keyof typeof AGENT_MODELS].primary); const sid = body.sessionId || crypto.randomUUID(); if (body.stream) { const readable = new ReadableStream({ async start(controller) { await streamChat({ model: selectedModel, systemPrompt: AGENT_PROMPTS[agentType] || AGENT_PROMPTS.nexus, messages: [{ role: "user", content: message }], agentType: modelKey, env, userId: session?.userId, onToken: (t) => sseSend(controller, "token", { token: t }), onToolCall: (tool, args) => sseSend(controller, "tool_call", { tool, args }), onToolResult: (tool, result) => sseSend(controller, "tool_result", { tool, result }), onArtifact: (a) => sseSend(controller, "artifact", a), onComplete: (fullText, usage) => { sseSend(controller, "done", { content: fullText, model: selectedModel, usage, sessionId: sid }); controller.close(); }, onError: (error) => { sseSend(controller, "error", { error }); controller.close(); } }); } }); return new Response(readable, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", ...rlH } }); } return (env as any)[bindingName].get((env as any)[bindingName].idFromName(sid)).fetch("https://do/chat", { method: "POST", body: JSON.stringify({ content: message, conversationId: sid, images: body.images, model: body.model }), headers: { "Content-Type": "application/json" } }); }
  if (path === "/api/missions" && request.method === "GET") { const user = requireSession(session); return ok(await listMissions(env.DB, user.userId)); }
  if (path === "/api/missions" && request.method === "POST") { const user = requireSession(session); const body = await parseJson<any>(request); const goal = textField(body.goal, "goal", LIMITS.goal); if (!goal) return ok({ error: "goal required" }, 400); const projectId = textField(body.projectId, "projectId", 100) || null; const rawSteps = Array.isArray(body.steps) ? body.steps : []; if (rawSteps.length > LIMITS.steps) return ok({ error: `at most ${LIMITS.steps} steps` }, 400); /* validate every step before writing anything, so a bad step cannot leave a half-created mission */ const planned = rawSteps.map((raw: any, i: number) => { const step = raw && typeof raw === "object" ? raw : {}; const task = textField(step.task, "task", LIMITS.task); return task ? { i, agent: normalizeAgent(step.agent), title: textField(step.title, "title", LIMITS.title, `Step ${i + 1}`), task } : null; }).filter(Boolean) as { i: number; agent: string; title: string; task: string }[]; const mission = await createMission(env.DB, goal, projectId, user.userId); const steps = []; for (const p of planned) steps.push(await addMissionStep(env.DB, mission.id, p.i, p.agent, p.title, p.task)); if (steps.length) await setMissionStatus(env.DB, mission.id, "running", null, null, user.userId); return ok({ ...mission, status: steps.length ? "running" : mission.status, steps, userId: user.userId }, 201); }
  if (path.startsWith("/api/missions/") && !path.includes("/steps/") && path.endsWith("/status") && request.method === "PATCH") { const user = requireSession(session); const id = path.split("/")[3]; const body = await parseJson<any>(request); const status = String(body.status || "") as MissionStatus; if (!["queued", "planning", "running", "completed", "failed", "cancelled"].includes(status)) return ok({ error: "invalid status" }, 400); const updated = await setMissionStatus(env.DB, id, status, body.result ?? null, body.error ?? null, user.userId); if (!updated) return ok({ error: "Not found" }, 404); return ok(await getMission(env.DB, id, user.userId)); }
  if (path.startsWith("/api/missions/") && path.endsWith("/steps") && request.method === "POST") { const user = requireSession(session); const id = path.split("/")[3]; const body = await parseJson<any>(request); const task = textField(body.task, "task", LIMITS.task); if (!task) return ok({ error: "task required" }, 400); if (body.index !== undefined && !(Number.isInteger(body.index) && body.index >= 0 && body.index < 10_000)) return ok({ error: "index must be a non-negative integer" }, 400); const current = await getMission(env.DB, id, user.userId); if (!current.mission) return ok({ error: "Not found" }, 404); if (current.steps.length >= LIMITS.steps) return ok({ error: `at most ${LIMITS.steps} steps` }, 400); const index = Number.isInteger(body.index) ? body.index : current.steps.length; if (current.steps.some((st: any) => (st.step_index ?? st.index) === index)) return ok({ error: "a step with that index already exists" }, 409); const step = await addMissionStep(env.DB, id, index, normalizeAgent(body.agent), textField(body.title, "title", LIMITS.title, `Step ${index + 1}`), task); await setMissionStatus(env.DB, id, "running", null, null, user.userId); return ok(step, 201); }
  if (path.startsWith("/api/missions/") && path.includes("/steps/") && path.endsWith("/status") && request.method === "PATCH") { const user = requireSession(session); const parts = path.split("/"); const stepId = parts[5]; const body = await parseJson<any>(request); const status = String(body.status || "") as any; if (!["queued", "running", "completed", "failed"].includes(status)) return ok({ error: "invalid step status" }, 400); const owned = await getMission(env.DB, parts[3], user.userId); if (!owned.mission || !owned.steps.some((st) => st.id === stepId)) return ok({ error: "Not found" }, 404); await setStepStatus(env.DB, stepId, status, body.result ?? null); return ok({ ok: true }); }
  if (path.startsWith("/api/missions/") && request.method === "GET") { const user = requireSession(session); const data = await getMission(env.DB, path.split("/")[3], user.userId); if (!data.mission) return ok({ error: "Not found" }, 404); return ok(data); }
  if (path === "/api/conversations" && request.method === "GET") { const user = requireSession(session); const r = await env.DB.prepare("SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100").bind(user.userId).all(); return ok(r.results); }
  if (path === "/api/conversations" && request.method === "POST") { const user = requireSession(session); const body = await parseJson<any>(request); const agentType = textField(body.agentType, "agentType", 32, "nexus"); const title = textField(body.title, "title", LIMITS.title, "New conversation"); const projectId = textField(body.projectId, "projectId", 100) || null; const id = crypto.randomUUID(); await env.DB.prepare("INSERT INTO conversations (id, agent_type, title, project_id, user_id) VALUES (?, ?, ?, ?, ?)").bind(id, agentType, title, projectId, user.userId).run(); return ok({ id }); }
  if (path.startsWith("/api/conversations/") && request.method === "GET") { const user = requireSession(session); const c = path.split("/")[3]; const conv = await env.DB.prepare("SELECT * FROM conversations WHERE id = ? AND user_id = ?").bind(c, user.userId).first(); if (!conv) return ok({ error: "Not found" }, 404); const msgs = await env.DB.prepare("SELECT * FROM messages WHERE conversation_id = ?").bind(c).all(); return ok({ conversation: conv, messages: msgs.results }); }
  if (path.startsWith("/api/conversations/") && request.method === "DELETE") { const user = requireSession(session); const c = path.split("/")[3]; const conv = await env.DB.prepare("SELECT id FROM conversations WHERE id = ? AND user_id = ?").bind(c, user.userId).first(); if (!conv) return ok({ error: "Not found" }, 404); await env.DB.prepare("DELETE FROM messages WHERE conversation_id = ?").bind(c).run(); await env.DB.prepare("DELETE FROM conversations WHERE id = ?").bind(c).run(); return ok({ ok: true }); }
  if (path === "/api/documents" && request.method === "POST") { const user = requireSession(session); const fd = await request.formData().catch(() => { throw badRequest("multipart/form-data body with a file field required"); }); const file = fd.get("file"); if (!file || typeof file === "string") return ok({ error: "file required" }, 400); const name = safeFileName(file.name); const id = crypto.randomUUID(); const key = `documents/${id}/${name}`; await env.BUCKET.put(key, file.stream()); await env.DB.prepare("INSERT INTO documents (id, source, source_key, title, status, user_id) VALUES (?, 'r2', ?, ?, 'pending', ?)").bind(id, key, name, user.userId).run(); await env.DOC_QUEUE.send({ documentId: id, source: "r2", sourceKey: key, title: name, userId: user.userId }); return ok({ documentId: id, status: "queued" }); }
  if (path === "/api/documents" && request.method === "GET") { const user = requireSession(session); const r = await env.DB.prepare("SELECT * FROM documents WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(user.userId).all(); return ok(r.results); }
  if (path === "/api/ingest" && request.method === "POST") { const user = requireSession(session); const body = await parseJson<any>(request); const text = body.text; if (typeof text !== "string" || !text.trim()) return ok({ error: "text required" }, 400); /* the RAG workflow passes the document between steps, and a step output over 1 MiB fails */ if (new TextEncoder().encode(text).length > LIMITS.ingestBytes) return ok({ error: `text too large (max ${LIMITS.ingestBytes} bytes)` }, 413); const title = textField(body.title, "title", LIMITS.title, "Inline text"); const id = crypto.randomUUID(); const key = `documents/${id}/inline.txt`; await env.BUCKET.put(key, text); await env.DB.prepare("INSERT INTO documents (id, source, source_key, title, status, user_id) VALUES (?, 'upload', ?, ?, 'pending', ?)").bind(id, key, title, user.userId).run(); await env.DOC_QUEUE.send({ documentId: id, source: "r2", sourceKey: key, title, userId: user.userId }); return ok({ documentId: id, status: "queued" }); }
  if (path === "/api/search" && request.method === "POST") { requireSession(session); const { query } = await parseJson<any>(request); const emb = await env.AI.run(MODELS.embeddings.primary, { text: [query] }); const v = (emb as any).data?.[0] ?? []; const r = await env.VECTORIZE.query(v, { topK: 10, returnMetadata: "all" }); return ok({ query, results: r.matches ?? [] }); }
  if (path === "/api/ai-search" && request.method === "POST") { requireSession(session); const { query } = await parseJson<any>(request); try { return ok(await env.AI_SEARCH.search({ query })); } catch { return ok({ error: "AI Search not configured" }, 502); } }
  if (path === "/api/artifacts" && request.method === "GET") { const user = requireSession(session); const cId = url.searchParams.get("conversationId"); if (cId) { const r = await env.DB.prepare("SELECT * FROM artifacts WHERE conversation_id = ? AND user_id = ? ORDER BY created_at DESC").bind(cId, user.userId).all(); return ok(r.results); } const r = await env.DB.prepare("SELECT * FROM artifacts WHERE user_id = ? ORDER BY created_at DESC LIMIT 100").bind(user.userId).all(); return ok(r.results); }
  if (path.startsWith("/api/artifacts/") && request.method === "GET") { const user = requireSession(session); const a = await env.DB.prepare("SELECT * FROM artifacts WHERE id = ? AND user_id = ?").bind(path.split("/")[3], user.userId).first(); if (!a) return ok({ error: "Not found" }, 404); if (a.r2_key) { const obj = await env.BUCKET.get(a.r2_key as string); if (obj) return new Response(obj.body, { headers: { "Content-Type": "image/png" } }); } return ok(a); }
  if (path.startsWith("/api/images/") && request.method === "GET") { requireSession(session); const key = assertSafeObjectKey(path.slice("/api/images/".length)); const obj = await env.BUCKET.get(key); if (!obj) return new Response("Not found", { status: 404 }); return new Response(obj.body, { headers: { "Content-Type": obj.httpMetadata?.contentType || "image/png" } }); }
  if (path === "/api/models" && request.method === "GET") return ok({ chat: MODELS.chat, vision: MODELS.vision, imageGen: MODELS.imageGen, stt: MODELS.stt, tts: MODELS.tts, embeddings: MODELS.embeddings, agentModels: AGENT_MODELS });
  if (path === "/api/stats" && request.method === "GET") { const t = await env.DB.prepare("SELECT COUNT(*) as count, SUM(input_tokens) as input_tokens, SUM(output_tokens) as output_tokens FROM usage").first(); const byA = await env.DB.prepare("SELECT agent_type, COUNT(*) as count, SUM(input_tokens) as input_tokens, SUM(output_tokens) as output_tokens FROM usage GROUP BY agent_type").all(); return ok({ total: t, byAgent: byA.results }); }
  if (path === "/api/projects" && request.method === "GET") { const user = requireSession(session); const r = await env.DB.prepare("SELECT * FROM projects WHERE user_id = ? ORDER BY created_at DESC").bind(user.userId).all(); return ok(r.results); }
  if (path === "/api/projects" && request.method === "POST") { const user = requireSession(session); const body = await parseJson<any>(request); const name = textField(body.name, "name", LIMITS.name); if (!name) return ok({ error: "name required" }, 400); const description = textField(body.description, "description", LIMITS.description); const systemPrompt = textField(body.systemPrompt, "systemPrompt", LIMITS.systemPrompt); const id = crypto.randomUUID(); await env.DB.prepare("INSERT INTO projects (id, name, description, system_prompt, user_id) VALUES (?, ?, ?, ?, ?)").bind(id, name, description, systemPrompt, user.userId).run(); return ok({ id, name }); }
  if (path.startsWith("/api/projects/") && request.method === "GET") { const user = requireSession(session); const id = path.split("/")[3]; const p = await env.DB.prepare("SELECT * FROM projects WHERE id = ? AND user_id = ?").bind(id, user.userId).first(); if (!p) return ok({ error: "Not found" }, 404); return ok(p); }
  // ---- Auth (register/login are public and rate limited per IP in fetch(); me/logout are behind AUTH_PREFIXES) ----
  if (path === "/api/auth/register" && request.method === "POST") {
    const { email, password } = await parseJson<any>(request);
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) return ok({ error: "email and password required" }, 400);
    if (isAllowedEmail(env, email)) return ok({ error: "This email can only be set up with its setup link" }, 403);
    // Two registrations racing past registerUser's lookup hit users.email UNIQUE; answer 409, not the raw SQL error.
    const s = await registerUser(env, email, password).catch((e: unknown) => { throw /UNIQUE/i.test(String((e as Error)?.message)) ? Object.assign(new Error("Email already registered"), { status: 409 }) : e; });
    return json({ token: s.token, userId: s.userId, email: s.email, expiresAt: s.expiresAt }, 201, { ...rlH, "Cache-Control": "no-store" });
  }
  if (path === "/api/auth/login" && request.method === "POST") {
    const { email, password } = await parseJson<any>(request);
    if (typeof email !== "string" || typeof password !== "string" || !email || !password || email.length > 254 || password.length > 200) return ok({ error: "Invalid credentials" }, 401);
    const s = await loginUser(env, email, password);
    if (!s) return ok({ error: "Invalid credentials" }, 401);
    return json({ token: s.token, userId: s.userId, email: s.email, expiresAt: s.expiresAt }, 200, { ...rlH, "Cache-Control": "no-store" });
  }
  if (path === "/api/auth/me" && request.method === "GET") { const user = requireSession(session); return json({ userId: user.userId, email: user.email, expiresAt: user.expiresAt }, 200, { ...rlH, "Cache-Control": "no-store" }); }
  if (path === "/api/auth/logout" && request.method === "POST") { const user = requireSession(session); await deleteSession(env, user.token); return ok({ ok: true }); }

  // ---- Connectors: the catalog is static; installed connections (mcp_connections) are always filtered by user_id ----
  if (path === "/api/connectors" && request.method === "GET") { requireSession(session); return ok(getConnectorsByCategory(url.searchParams.get("category") || undefined)); }
  if (path === "/api/connectors/installed" && request.method === "GET") { const user = requireSession(session); const r = await env.DB.prepare("SELECT * FROM mcp_connections WHERE user_id = ? ORDER BY created_at DESC").bind(user.userId).all(); return ok(r.results); }
  if (path === "/api/connectors/install" && request.method === "POST") {
    const user = requireSession(session);
    const { connectorId, name } = await parseJson<any>(request);
    const c = typeof connectorId === "string" ? getConnector(connectorId) : undefined;
    if (!c) return ok({ error: "Not found" }, 404);
    const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 100) : c.name;
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO mcp_connections (id, name, url, status, tools, user_id) VALUES (?, ?, ?, 'pending_auth', '[]', ?)").bind(id, label, c.mcpUrl, user.userId).run();
    return ok({ id, connector: c, status: "pending_auth", userId: user.userId }, 201);
  }
  if (path.startsWith("/api/connectors/") && request.method === "GET") {
    const user = requireSession(session);
    const id = pathId(path);
    const c = getConnector(id);
    if (c) return ok(c);
    const row = await env.DB.prepare("SELECT * FROM mcp_connections WHERE id = ? AND user_id = ?").bind(id, user.userId).first();
    if (!row) return ok({ error: "Not found" }, 404);
    return ok(row);
  }
  if (path.startsWith("/api/connectors/") && request.method === "DELETE") {
    const user = requireSession(session);
    const id = pathId(path);
    const r = await env.DB.prepare("DELETE FROM mcp_connections WHERE id = ? AND user_id = ?").bind(id, user.userId).run();
    if (!(r.meta?.changes ?? 0)) return ok({ error: "Not found" }, 404);
    return ok({ ok: true });
  }

  // ---- Plugins: built-in catalog is read-only; installed rows carry user_id (migration 0006) ----
  if (path === "/api/plugins" && request.method === "GET") { const user = requireSession(session); return ok(await listPlugins(env.DB, user.userId)); }
  if (path === "/api/plugins" && request.method === "POST") { const user = requireSession(session); const p = validatePluginInput(await parseJson<any>(request)); const id = await installPlugin(env.DB, user.userId, p); return ok({ id, ...p }, 201); }
  if (path.startsWith("/api/plugins/") && request.method === "PATCH") {
    const user = requireSession(session);
    const id = pathId(path);
    if (isBuiltinPluginId(id)) return ok({ error: "Built-in plugins are read-only" }, 403);
    const { enabled } = await parseJson<any>(request);
    if (typeof enabled !== "boolean") return ok({ error: "enabled must be a boolean" }, 400);
    if (!(await togglePlugin(env.DB, user.userId, id, enabled))) return ok({ error: "Not found" }, 404);
    return ok({ ok: true });
  }
  if (path.startsWith("/api/plugins/") && request.method === "DELETE") {
    const user = requireSession(session);
    const id = pathId(path);
    if (isBuiltinPluginId(id)) return ok({ error: "Built-in plugins are read-only" }, 403);
    if (!(await uninstallPlugin(env.DB, user.userId, id))) return ok({ error: "Not found" }, 404);
    return ok({ ok: true });
  }

  // ---- Code, sandbox, tools, browser (all behind AUTH_PREFIXES; sandbox is keyed per user) ----
  if (path === "/api/code/run" && request.method === "POST") { const user = requireSession(session); const { code, language } = await parseJson<any>(request); if (typeof code !== "string" || !code) return ok({ error: "code required" }, 400); if (code.length > 100_000) return ok({ error: "code too long" }, 400); if (language !== undefined && !["python", "javascript", "typescript"].includes(language)) return ok({ error: "unsupported language" }, 400); return ok(await runCodeTool({ code, language }, env, user.userId)); }
  if (path === "/api/sandbox/exec" && request.method === "POST") {
    const user = requireSession(session);
    const { command, args } = await parseJson<any>(request);
    if (typeof command !== "string" || !command.trim()) return ok({ error: "command required" }, 400);
    if (args !== undefined && (!Array.isArray(args) || args.some((a: unknown) => typeof a !== "string"))) return ok({ error: "args must be an array of strings" }, 400);
    const full = [command, ...((args as string[] | undefined) ?? []).map(shellQuote)].join(" ");
    if (full.length > 8192) return ok({ error: "command too long" }, 400);
    const { getSandbox } = await import("@cloudflare/sandbox");
    const r = await getSandbox(env.SANDBOX, user.userId).exec(full, { cwd: SANDBOX_ROOT, timeout: 60_000 });
    return ok({ stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode });
  }
  if (path === "/api/sandbox/write" && request.method === "POST") {
    const user = requireSession(session);
    const { path: fp, content } = await parseJson<any>(request);
    const safePath = assertSafeSandboxPath(fp);
    if (typeof content !== "string") return ok({ error: "content must be a string" }, 400);
    if (content.length > 1_000_000) return ok({ error: "content too large" }, 413);
    const { getSandbox } = await import("@cloudflare/sandbox");
    await getSandbox(env.SANDBOX, user.userId).writeFile(safePath, content);
    return ok({ ok: true, path: safePath });
  }
  if (path === "/api/sandbox/read" && request.method === "POST") {
    const user = requireSession(session);
    const { path: fp } = await parseJson<any>(request);
    const safePath = assertSafeSandboxPath(fp);
    const { getSandbox } = await import("@cloudflare/sandbox");
    const f = await getSandbox(env.SANDBOX, user.userId).readFile(safePath);
    return ok({ path: safePath, content: f.content, encoding: f.encoding ?? "utf-8" });
  }
  if (path === "/api/tools/execute" && request.method === "POST") { const user = requireSession(session); const { tool, args } = await parseJson<any>(request); if (typeof tool !== "string" || !tool || tool.length > 64) return ok({ error: "tool required" }, 400); if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) return ok({ error: "args must be an object" }, 400); if (JSON.stringify(args ?? {}).length > LIMITS.toolArgsBytes) return ok({ error: "args too large" }, 413); return ok(await executeTool(tool, args ?? {}, env, { userId: user.userId })); }
  if (path === "/api/browser/screenshot" && request.method === "POST") { requireSession(session); const { url: t } = await parseJson<any>(request); const safe = assertPublicHttpUrl(t); const r: Response = await (env.BROWSER as any).quickAction("screenshot", { url: safe.toString() }); if (!r.ok) return browserFailed(r, rlH); const type = r.headers.get("Content-Type") || ""; return new Response(r.body, { headers: { "Content-Type": /^image\//i.test(type) ? type : "image/png", "Cache-Control": "no-store", ...rlH } }); }
  if (path === "/api/browser/markdown" && request.method === "POST") { requireSession(session); const { url: t } = await parseJson<any>(request); const safe = assertPublicHttpUrl(t); const r: Response = await (env.BROWSER as any).quickAction("markdown", { url: safe.toString() }); if (!r.ok) return browserFailed(r, rlH); const md = markdownFromQuickAction(await r.text()); if (md === null) return browserFailed(r, rlH); return new Response(md, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "no-store", ...rlH } }); }
  if (path.startsWith("/api/projects/") && request.method === "DELETE") { const user = requireSession(session); const id = path.split("/")[3]; const r = await env.DB.prepare("DELETE FROM projects WHERE id = ? AND user_id = ?").bind(id, user.userId).run(); if (!(r.meta?.changes ?? 0)) return ok({ error: "Not found" }, 404); return ok({ ok: true }); }
  return new Response("Not found", { status: 404, headers: rlH });
}

/** Browser Run answered an error (target unreachable, timeout, quota): say so with 502 instead of relaying its body as a 200 page or PNG. */
function browserFailed(r: Response, rlH: Record<string, string>): Response { console.error("Browser Run quick action failed:", r.status); return json({ error: "Browser request failed" }, 502, rlH); }

/** POSIX single-quote one argument so /api/sandbox/exec args cannot inject extra shell syntax. */
function shellQuote(arg: string): string { return "'" + arg.replace(/'/g, "'\\''") + "'"; }

/** Keep upload names to one safe path segment: no slashes, dot-prefixes, control or odd characters. */
function safeFileName(raw: unknown): string { const base = String(raw ?? "").split(/[\\/]/).pop() ?? ""; const cleaned = base.replace(/[^\w.\- ]+/g, "_").replace(/^[.\s]+/, "").slice(0, 200).trim(); return cleaned || "upload"; }

/** Third path segment, URL-decoded; a malformed %-escape is the client's error (400), not a 500. */
function pathId(path: string): string { try { return decodeURIComponent(path.split("/")[3] || ""); } catch { throw badRequest("Invalid id in path"); } }
