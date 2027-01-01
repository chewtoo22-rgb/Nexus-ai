import { AuthorizationError, CimdFetchError, OAuthAuthorizationServer, OAuthResourceServer, insufficientScope, type AuthRequest, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { normalizeEmail, registerUser, verifyCredentials } from "./auth";
import type { Env } from "./index";
import { createNexusServer, type ConnectorUser } from "./mcp-server";
import { checkRateLimit } from "./rate-limit";
import { timingSafeEqual } from "./security";

/**
 * The /mcp connector and the OAuth 2.1 sign-in that Claude and ChatGPT require in front of it.
 *
 * Anyone can register a Nexus account, so an account alone is not enough: its email must also be listed in the
 * MCP_ALLOWED_EMAILS secret. The list is checked at sign-in and again on every call, and an unset list allows nobody.
 */
const SCOPE = "mcp";
const SCOPES = [SCOPE, "offline_access"];
const DAY = 24 * 60 * 60;

export function isConnectorPath(path: string): boolean {
  return path === "/mcp" || path.startsWith("/mcp/") || path === "/authorize" || path === "/setup" || path.startsWith("/oauth/") || path.startsWith("/.well-known/oauth-");
}

function allowedEmails(env: Env): Set<string> {
  return new Set((env.MCP_ALLOWED_EMAILS ?? "").split(",").map(normalizeEmail).filter(Boolean));
}

/**
 * Whether the owner lets this email use Nexus: the connector, and every app route that spends quota (index.ts).
 * Nexus does not verify emails, so an allowed address can only be registered with the setup code, not through the public route.
 */
export function isAllowedEmail(env: Env, email: unknown): boolean {
  return typeof email === "string" && allowedEmails(env).has(normalizeEmail(email));
}

function buildConnector(origin: string) {
  const resource = `${origin}/mcp`;
  const authServer = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    scopesSupported: SCOPES,
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: "/oauth/register", // for clients without Client ID Metadata Documents
    refreshTokenIdleTTL: 30 * DAY, // sign in again only after a month without use
  });
  const resourceServer = new OAuthResourceServer<Env, ConnectorUser>({
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Nexus AI" },
    requiredScopes: [SCOPE],
    validateToken: (env) => async (audience, token) => {
      const valid = await authServer.validateToken<ConnectorUser>(audience, token, env);
      return valid && allowedEmails(env).has(valid.props.email) ? valid : null;
    },
    handler: {
      async fetch(request, env, ctx) {
        if (!ctx.auth.scope.includes(SCOPE)) return insufficientScope(ctx.auth, [SCOPE]);
        const user = ctx.props;
        if (env.MCP_LIMITER && !(await env.MCP_LIMITER.limit({ key: user.userId })).success) {
          return Response.json({ error: "Rate limit exceeded" }, { status: 429, headers: { "Retry-After": "60" } });
        }
        return createMcpHandler(() => createNexusServer(env, user))(request, env, ctx);
      },
    },
  });
  return { authServer, resourceServer };
}

// The issuer and resource are the address the client used (workers.dev, a preview URL, a custom domain or localhost).
const connectors = new Map<string, ReturnType<typeof buildConnector>>();
function connectorFor(origin: string) {
  let connector = connectors.get(origin);
  if (!connector) {
    if (connectors.size >= 20) connectors.clear();
    connector = buildConnector(origin);
    connectors.set(origin, connector);
  }
  return connector;
}

export async function handleConnector(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/setup") return setup(request, env, url);
  const { authServer, resourceServer } = connectorFor(url.origin);
  if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/") || url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
    return resourceServer.fetch(request, env, ctx);
  }
  if (url.pathname === "/authorize") return authorize(request, env, authServer);
  if (url.pathname === "/oauth/register" && request.method === "POST" && !(await underAuthLimit(request, env, "register"))) {
    return Response.json({ error: "temporarily_unavailable", error_description: "Too many registrations" }, { status: 429, headers: { "Retry-After": "900" } });
  }
  return authServer.fetch(request, env, ctx);
}

/** The per-IP bucket /api/auth/login uses (10 per 15 minutes). Sign-in shares it with login, so guesses here count there too. */
async function underAuthLimit(request: Request, env: Env, prefix = ""): Promise<boolean> {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return (await checkRateLimit(env, prefix ? `${prefix}:${ip}` : ip, "auth")).allowed;
}

/** The sign-in and consent page: GET shows it, POST checks the Nexus account and hands the client its code. */
async function authorize(request: Request, env: Env, authServer: OAuthAuthorizationServer<Env>): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const oauth = authServer.getOAuthApi(env);
  // The form posts back to this same address, so the client's request is still in the query string.
  const show = async (status: number, error = "", email = "") => {
    const authRequest: AuthRequest = await oauth.parseAuthRequest(new Request(request.url, { headers: request.headers }));
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    consent.headers.set("Content-Type", "text/html; charset=utf-8");
    consent.headers.set("Cache-Control", "no-store");
    return new Response(consentPage(details, consent.handle, error, email), { status, headers: consent.headers });
  };
  try {
    if (!allowedEmails(env).size) return message("This connector is switched off", "Its owner has not set MCP_ALLOWED_EMAILS on the Nexus Worker yet, so nobody can sign in.", 503);
    if (request.method === "GET") return await show(200);

    const form = await request.formData().catch(() => new FormData());
    const field = (name: string) => { const value = form.get(name); return typeof value === "string" ? value : ""; };
    const handle = field("handle");
    if (field("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const email = field("email");
    const password = field("password");
    if (!(await underAuthLimit(request, env))) return await show(429, "Too many attempts. Wait 15 minutes and try again.", email);
    const user = email && password && email.length <= 254 && password.length <= 200 ? await verifyCredentials(env, email, password) : null;
    // One message for a wrong password and for an account off the list, so the page does not confirm passwords to strangers.
    if (!user || !allowedEmails(env).has(user.email)) return await show(401, "That email and password can't open this connector.", email);

    const approved = await oauth.approveConsent(request, handle, { scope: SCOPES });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: user.id,
      metadata: {},
      scope: approved.request.scope,
      props: { userId: user.id, email: user.email } satisfies ConnectorUser,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return message("Sign-in could not continue", `${error.description} Go back to the app and connect again.`, 400);
    if (error instanceof CimdFetchError) return message("Sign-in could not continue", "The app asking for access could not be verified.", 400);
    console.error("Connector sign-in failed:", error);
    return message("Something went wrong", "Nexus could not complete the sign-in. Try again in a moment.", 500);
  }
}

/**
 * One-time account setup: a link carrying the MCP_SETUP_CODE secret lets the owner pick a password for an allowed email.
 * It stops working for an email once that email has an account, and is off while either secret is unset.
 */
async function setup(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  try {
    if (!(await underAuthLimit(request, env, "setup"))) return message("Too many attempts", "Wait 15 minutes and open the link again.", 429);
    const expected = env.MCP_SETUP_CODE ?? "";
    const given = url.searchParams.get("code") ?? "";
    const encoder = new TextEncoder();
    if (expected.length < 24 || !timingSafeEqual(encoder.encode(given), encoder.encode(expected))) return message("This setup link does not work", "It may be incomplete or already replaced. Ask for a new one.", 404);
    const open: string[] = [];
    for (const email of allowedEmails(env)) if (!(await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first())) open.push(email);
    if (!open.length) return message("Your login is already set up", `Add ${url.origin}/mcp as a custom connector in Claude or ChatGPT, then sign in with your email and password.`, 200);
    if (request.method === "GET") return html(setupPage(open, ""), 200);

    const form = await request.formData().catch(() => new FormData());
    const email = form.get("email");
    const password = form.get("password");
    if (typeof email !== "string" || !open.includes(email)) return html(setupPage(open, "Pick one of the emails listed."), 400);
    if (typeof password !== "string" || password.length < 10 || password.length > 200) return html(setupPage(open, "Use 10 to 200 characters for the password."), 400);
    if (password !== form.get("repeat")) return html(setupPage(open, "The two passwords are different."), 400);
    await registerUser(env, email, password);
    return message("Your login is ready", `Add ${url.origin}/mcp as a custom connector in Claude or ChatGPT, then sign in with this email and password.`, 201);
  } catch (error) {
    console.error("Connector setup failed:", error);
    return message("Something went wrong", "Nexus could not create the login. Try again in a moment.", 500);
  }
}

const esc = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(900px 600px at 50% -20%,#21145c88,transparent 65%),#070a12;color:#f4f7fb;font:15px/1.55 Inter,ui-sans-serif,system-ui,sans-serif}main{width:min(420px,100%);background:#0d1220;border:1px solid #202a3d;border-radius:20px;padding:28px;box-shadow:0 24px 80px #0008}.orb{width:38px;height:38px;border-radius:12px;background:linear-gradient(135deg,#7c5cff,#22d3ee);margin-bottom:18px}h1{font-size:21px;line-height:1.3;margin:0 0 10px}p{margin:0 0 14px;color:#a9b5c8}b{color:#f4f7fb;overflow-wrap:anywhere}label{display:block;margin:14px 0 6px;font-weight:600}input,select{width:100%;padding:12px;border-radius:11px;border:1px solid #2c3850;background:#070a12;color:inherit;font:inherit}input:focus-visible,select:focus-visible,button:focus-visible{outline:2px solid #22d3ee;outline-offset:2px}.row{display:flex;gap:10px;margin-top:22px}button{flex:1;padding:12px;border-radius:11px;border:1px solid #2c3850;background:#111827;color:inherit;font:600 15px/1.2 inherit;font-family:inherit;cursor:pointer}button.go{background:#6a48f5;border-color:#6a48f5;color:#fff}.error{color:#ffb4c0;border:1px solid #fb718566;background:#fb718514;border-radius:11px;padding:10px 12px}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main><div class="orb" aria-hidden="true"></div>${body}</main></body></html>`;
}

function message(title: string, text: string, status: number): Response {
  return html(page(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`), status);
}

function html(body: string, status: number): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", "Referrer-Policy": "no-referrer" } });
}

function setupPage(emails: string[], error: string): string {
  const field = emails.length === 1
    ? `<input id="email" name="email" type="email" autocomplete="username" readonly value="${esc(emails[0])}">`
    : `<select id="email" name="email">${emails.map((email) => `<option>${esc(email)}</option>`).join("")}</select>`;
  return page("Set up Nexus AI", `<h1>Choose your Nexus password</h1>
<p>You'll use this email and password once in each app, when you connect Claude or ChatGPT to your Nexus tools.</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<form method="post"><label for="email">Email</label>${field}
<label for="password">Password, 10 characters or more</label><input id="password" name="password" type="password" autocomplete="new-password" minlength="10" maxlength="200" required>
<label for="repeat">Password again</label><input id="repeat" name="repeat" type="password" autocomplete="new-password" minlength="10" maxlength="200" required>
<div class="row"><button class="go">Create my login</button></div></form>`);
}

/** Client names and addresses come from whoever registered the client, so every value is escaped. */
function consentPage(details: ConsentDescription, handle: string, error: string, email: string): string {
  const who = details.clientDomain ? `Published by <b>${esc(details.clientDomain)}</b>.` : "This app registered itself, so its name is not verified.";
  return page("Connect to Nexus AI", `<h1>Let ${esc(details.clientName)} use your Nexus tools?</h1>
<p>${who} Access will be sent to <b>${esc(details.redirectHost)}</b>.</p>
${details.redirectIsLoopback ? "<p><b>That is an app on this computer.</b> Continue only if you just started connecting it.</p>" : ""}
<p>It will be able to search, read pages, use your AI models, and save and read your Nexus artifacts and documents.</p>
${error ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<label for="email">Nexus email</label><input id="email" name="email" type="email" autocomplete="username" required value="${esc(email)}">
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="row"><button class="go" name="decision" value="approve">Allow</button><button name="decision" value="deny" formnovalidate>Deny</button></div></form>`);
}
