# Nexus AI

Cloudflare Workers agent workspace: five specialist agents, streaming chat, optional MCP, and Workers AI models.

This is a **worker + static UI**, not a complete “AI operating system.” Several advertised surfaces (OAuth connectors, plugin runtime, browser click automation) are catalogs or stubs. Chat, rate limits, auth, sandbox (auth-gated), RAG ingest, and MCP search/translate tools are the real surface.

## What actually works

| Surface | Status |
|---|---|
| Streaming chat UI (`/api/chat`) | Live, **sign-in required** (SSE `type` field + `event:` name) |
| Five agent prompts / model routing | Live |
| Auth (register/login, PBKDF2) | Live — required for chat and every other route that spends quota or holds data |
| Rate limiting | Live on API + upgrade routes |
| MCP connector (`/mcp`) | Seven tools for Claude, ChatGPT and other MCP clients, behind OAuth sign-in and an owner-set allow list. **No `run_code`.** |
| Sandbox / `run_code` | Live **only with a Bearer token** |
| Connector install | Records a pending connection per user; **does not complete OAuth** |
| `browser_action` | Explicitly unimplemented |
| `delegate_to_agent` | One-shot specialist model call |

## AI SDK

The worker uses the Vercel AI SDK v7 (`streamText` with `tool()` + `execute`, `stopWhen: stepCountIs(5)`). Chat and agent sockets run up to five model steps, so a tool's result goes back to the model before it answers; the last step is offered no tools, so it always ends in a text answer.

Chat and agent sockets share one path (`src/streaming.ts`). If the first model fails, returns something unreadable or says nothing, the agent's fallback model is tried. A model that sends nothing for 45 seconds is given up on. An answer that was cut off or hit the length limit is still delivered, with `incomplete` set, and the page offers to continue it.

A chat is remembered by its `sessionId` (8 to 64 letters, digits, `-` or `_`): each request gets the earlier answered turns from D1, and the page brings the conversation back after a reload. Agent sockets keep up to 48 messages in their Durable Object's own storage. If an answer can't be saved it is still delivered, with `saved: false`.

## Security notes

- Chat, sandbox, documents, plugins, search, projects, artifacts, images, missions, voice, and agent websockets require `Authorization: Bearer <token>` from an account whose email is in the `MCP_ALLOWED_EMAILS` secret. Other accounts get 403 on all of them, and while the secret is unset nobody gets in. Agent and voice sockets check the login again on every message, so signing out or coming off the list ends them too. `/mcp` takes only its own OAuth tokens (see below).
- Conversation, document, and project rows are scoped to the authenticated `user_id`. Unowned (`NULL`) legacy rows are no longer world-readable.
- Client-supplied model IDs are allowlisted against `MODELS.chat`.
- Chat messages are capped at 8k characters, over HTTP, agent sockets and voice. Agent sockets and voice also have hourly limits per user.
- Text that agents read (web pages, search results, images, documents) is marked as untrusted for the model. Once an agent has read some while answering a message, it can only open addresses that the user gave or that appear in what it read, and it cannot run code if it has also read private data.
- R2 object keys are sanitized before fetch. `/api/images/*` serves only files the tools made, and only to the user they were made for.
- Browser/fetch tools reject localhost, link-local, and RFC1918 targets, including IPv6 addresses that carry one.
- Accounts are made only with the setup link (below). `/api/auth/register` always answers 403.
- `/api/auth/register` and `/api/auth/login` are the only public credential routes; they share a tighter bucket per network (10 requests / 15 min; one IPv4 address or one IPv6 /64) on top of the global API limit. Sign-ins are also limited to 30 an hour per email from networks that account has not signed in from before. The counts live in the `RateLimiter` Durable Object, so simultaneous requests are counted one by one. Every other `/api/auth/*`, `/api/connectors*`, `/api/plugins*`, `/api/sandbox/*`, `/api/code/run`, `/api/tools/execute` and `/api/browser/*` route needs a Bearer token.
- Installed connectors (`mcp_connections`, migration `0005`) and installed plugins (`plugins`, migration `0006`) are read and changed only `WHERE user_id = ?`. Built-in plugins are read-only. Legacy rows with `NULL` `user_id` are no longer visible to anyone.
- `/api/sandbox/read|write` paths are confined to `/workspace` (no `..`, NUL or backslashes); each user gets their own sandbox.
- Text inputs are capped (titles/names 200, descriptions 2k, goals 2k, step tasks and system prompts 8k chars; at most 50 steps per mission; inline ingest 900 KB; uploaded files 10 MB; tool args 100 KB; URLs 2048). Uploaded file names are reduced to one safe path segment.
- Errors meant for the client keep their 4xx status and message; anything else (D1, sandbox, browser bindings) is logged and answered as a generic 500 `Internal error`.

Missions are a list to plan and track work in: nothing in Nexus runs the steps, so a mission stays `queued` until a client changes its status. Missions and their steps are scoped to the authenticated `user_id` (migration `0005`). `/api/search` and `search_knowledge` return only chunks from the caller's own documents, which are indexed in a Vectorize namespace per user (documents indexed before this have to be uploaded again), and memory tools work only in agent (websocket) sessions. Each signed-in user gets their own voice Durable Object, and their own agent Durable Object per agent type and `?id=`, so voice conversations, agent history and memory are never shared between users.

Known remaining gaps:
- `/api/ai-search` still queries one AI Search index shared by every signed-in user.
- `/api/stats` is global.
- Connector install records (`mcp_connections`) are stored per user, but nothing connects to them yet.
- `browser_action` is unimplemented.

`npm test` runs route tests against the real Worker fetch handler with an in-memory D1 and KV, then signs in to `/mcp` and calls every tool with the official MCP clients against a local `wrangler dev` (Node 22+). Workers AI, Browser Run and Vectorize are faked there.

## Connect Claude and ChatGPT

The connector address is `https://<your-worker-host>/mcp`, with no slash at the end. Before the first connection, once:

1. Apply the migrations: `npm run db:init`.
2. Add two **secrets** to the Worker (`npx wrangler secret put NAME`, or Settings, Variables and Secrets in the dashboard). Use secrets and not plain variables, because a deploy removes plain variables set in the dashboard.
   - `MCP_ALLOWED_EMAILS`: your email, or several with commas. While it is unset, nobody can connect or use the chat app.
   - `MCP_SETUP_CODE`: a random code of 24 or more letters and digits, for example from `openssl rand -hex 24`.
3. Open `https://<your-worker-host>/setup?code=<the code>` and choose a password. The link stops working for an email once it has an account, and there is no other way to make one, so nobody else can claim yours. You can delete `MCP_SETUP_CODE` afterwards.

Then add the address in each app and sign in with that account on the page Nexus opens:

- **Claude:** Connectors, **+ Add**, **Add custom connector**. Keep OAuth as the sign-in method.
- **ChatGPT (web):** Plugins, **+**, **Add custom MCP server**. Choose OAuth.

`web_search` uses [Tavily](https://tavily.com), whose free plan gives 1,000 searches a month with no card. Create a key there and add it as the secret `TAVILY_API_KEY`; until then the tool says it is not set up. The chat app's agents use the same key.

Taking an email off the list cuts off its connected apps and its chat sign-in at once. Tools: `web_search`, `browser_navigate`, `analyze_image`, `search_knowledge`, `translate`, `create_artifact`, `get_artifact`. Each user gets 60 requests a minute.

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
