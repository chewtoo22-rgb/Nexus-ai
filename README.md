# Nexus AI

Cloudflare Workers agent workspace: five specialist agents, streaming chat, optional MCP, and Workers AI models.

This is a **worker + static UI**, not a complete “AI operating system.” Several advertised surfaces (OAuth connectors, plugin runtime, browser click automation) are catalogs or stubs. Chat, rate limits, auth, sandbox (auth-gated), RAG ingest, and MCP search/translate tools are the real surface.

## What actually works

| Surface | Status |
|---|---|
| Streaming chat UI (`/api/chat`) | Live (SSE `type` field + `event:` name) |
| Five agent prompts / model routing | Live |
| Auth (register/login, PBKDF2) | Live — required for sandbox, documents, plugins, stats |
| Rate limiting | Live on API + upgrade routes |
| MCP connector (`/mcp`) | Seven tools for Claude, ChatGPT and other MCP clients, behind OAuth sign-in and an owner-set allow list. **No `run_code`.** |
| Sandbox / `run_code` | Live **only with a Bearer token** |
| Connector install | Records a pending connection per user; **does not complete OAuth** |
| `browser_action` | Explicitly unimplemented |
| `delegate_to_agent` | One-shot specialist model call |

## AI SDK

The worker uses the Vercel AI SDK v7 (`streamText` with `tool()` + `execute`, `stopWhen: stepCountIs(4)`). Streaming chat runs up to four model steps, so a tool's result goes back to the model before it answers; the last step is offered no tools, so it always ends in a text answer.

## Security notes

- Sandbox, documents, plugins, search, projects, artifacts, images, missions, voice, and agent websockets require `Authorization: Bearer <token>`. `/mcp` takes only its own OAuth tokens (see below).
- Conversation, document, and project rows are scoped to the authenticated `user_id`. Unowned (`NULL`) legacy rows are no longer world-readable.
- Client-supplied model IDs are allowlisted against `MODELS.chat`.
- Chat messages are capped at 8k characters.
- R2 object keys are sanitized before fetch.
- Browser/fetch tools reject localhost, link-local, and RFC1918 targets.
- `/api/auth/register` and `/api/auth/login` are the only public credential routes; they share a tighter per-IP bucket (10 requests / 15 min) on top of the global API limit. Every other `/api/auth/*`, `/api/connectors*`, `/api/plugins*`, `/api/sandbox/*`, `/api/code/run`, `/api/tools/execute` and `/api/browser/*` route needs a Bearer token.
- Installed connectors (`mcp_connections`, migration `0005`) and installed plugins (`plugins`, migration `0006`) are read and changed only `WHERE user_id = ?`. Built-in plugins are read-only. Legacy rows with `NULL` `user_id` are no longer visible to anyone.
- `/api/sandbox/read|write` paths are confined to `/workspace` (no `..`, NUL or backslashes); each user gets their own sandbox.
- Text inputs are capped (titles/names 200, descriptions 2k, goals 2k, step tasks and system prompts 8k chars; at most 50 steps per mission; inline ingest 900 KB; tool args 100 KB; URLs 2048). Uploaded file names are reduced to one safe path segment.
- Errors meant for the client keep their 4xx status and message; anything else (D1, sandbox, browser bindings) is logged and answered as a generic 500 `Internal error`.

Missions and their steps are scoped to the authenticated `user_id` (migration `0005`). In chat, `search_knowledge` returns only chunks from the caller's own documents, anonymous `/api/chat` callers get no knowledge-base, AI Search or document-ingest tools, and memory tools work only in agent (websocket) sessions. Each signed-in user gets their own agent Durable Object per agent type and `?id=`, so agent history and memory are never shared between users.

Known remaining gaps:
- `/api/search` and `/api/ai-search` still query one index shared by every signed-in user (vectors carry no owner).
- `/api/stats` is global.
- `/api/chat` is public by design, so anyone can use the owner's Workers AI and Browser Run quota through it (100 requests an hour per IP).
- Connector install records (`mcp_connections`) are stored per user, but nothing connects to them yet.
- `browser_action` is unimplemented.

`npm test` runs route tests against the real Worker fetch handler with an in-memory D1 and KV, then signs in to `/mcp` and calls every tool with the official MCP clients against a local `wrangler dev` (Node 22+). Workers AI, Browser Run and Vectorize are faked there.

## Connect Claude and ChatGPT

The connector address is `https://<your-worker-host>/mcp`, with no slash at the end. Before the first connection, once:

1. Apply the migrations: `npm run db:init`.
2. Add two **secrets** to the Worker (`npx wrangler secret put NAME`, or Settings, Variables and Secrets in the dashboard). Use secrets and not plain variables, because a deploy removes plain variables set in the dashboard.
   - `MCP_ALLOWED_EMAILS`: your email, or several with commas. While it is unset, nobody can connect.
   - `MCP_SETUP_CODE`: a random code of 24 or more letters and digits, for example from `openssl rand -hex 24`.
3. Open `https://<your-worker-host>/setup?code=<the code>` and choose a password. The link stops working for an email once it has an account, and `/api/auth/register` refuses allowed emails, so nobody else can claim yours. You can delete `MCP_SETUP_CODE` afterwards.

Then add the address in each app and sign in with that account on the page Nexus opens:

- **Claude:** Connectors, **+ Add**, **Add custom connector**. Keep OAuth as the sign-in method.
- **ChatGPT (web):** Plugins, **+**, **Add custom MCP server**. Choose OAuth.

`web_search` uses [Tavily](https://tavily.com), whose free plan gives 1,000 searches a month with no card. Create a key there and add it as the secret `TAVILY_API_KEY`; until then the tool says it is not set up. The chat app's agents use the same key, and `/api/chat` needs no login, so visitors to the app can use up the month's searches too.

Taking an email off the list cuts off its connected apps at once. Tools: `web_search`, `browser_navigate`, `analyze_image`, `search_knowledge`, `translate`, `create_artifact`, `get_artifact`. Each user gets 60 requests a minute.

## Deploy

1. Create Cloudflare resources (or run `npm run setup` on a machine with Wrangler):
   - D1: `nemotron-nexus-db`
   - R2: `nemotron-nexus-bucket`
   - KV: `CACHE`, `SESSIONS`
   - Vectorize: `nemotron-nexus-index` (1024, cosine)
   - Queue: `nemotron-nexus-docs`
2. Put real IDs in `wrangler.jsonc` (replace every `REPLACE_WITH_...`). Deploy **will fail** while placeholders remain.
3. Deploys run through Cloudflare Workers Builds, which is connected to this repo and builds every push to `main`. No GitHub Actions secrets are needed.
4. `npm run db:init` then push `main`. It applies every pending file in `migrations/` in order (`0004_missions` creates the mission tables that `0005` alters; `0006` adds `plugins.user_id`, which the plugin routes need; `0007` adds `artifacts.user_id`, which the artifact routes and MCP tools need). `npm test` checks that the migrations and `schema.sql` describe the same tables.

```bash
npm install
npm run setup
# edit wrangler.jsonc
npm run db:init
npm run deploy
```

Wrangler / workerd does **not** work on Termux.

## Security notes

- Sandbox exec, code run, document ingest, plugin mutation, and listing all conversations require `Authorization: Bearer <token>`.
- Browser/fetch tools reject localhost, link-local, and RFC1918 targets.
- Passwords are PBKDF2-SHA-256 (100k). Legacy `salt:sha256` hashes still verify.
- MCP does not expose code execution.

## Endpoints

- WebSocket: `/api/agent/:type`, `/voice`
- MCP: `/mcp`, with OAuth at `/authorize`, `/oauth/*` and `/.well-known/oauth-*`
- REST under `/api/` (`/health`, `/chat`, `/models`, `/auth/*`, gated `/sandbox/*`, `/code/run`, `/documents`, …)
