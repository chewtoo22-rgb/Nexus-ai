import { readFileSync, readdirSync } from "node:fs";

const source = readFileSync("src/index.ts", "utf8");
const failures = [];
const fail = (msg) => failures.push(msg);

const requiredProtectedPrefixes = [
  "/api/chat",
  "/api/documents",
  "/api/ingest",
  "/api/plugins",
  "/api/tools/execute",
  "/api/connectors",
  "/api/sandbox",
  "/api/code/",
  "/api/browser/",
  "/api/projects",
  "/api/auth/me",
  "/api/auth/logout",
];
const ragRoutes = ["/api/search", "/api/ai-search"];

// Routes restored from eb1ee71 (dropped by 98f6091). Each must exist in handleApi.
// public: true means it must stay reachable without a Bearer token (credential endpoints).
const restoredRoutes = [
  { method: "POST", path: "/api/auth/register", public: true },
  { method: "POST", path: "/api/auth/login", public: true },
  { method: "POST", path: "/api/auth/logout" },
  { method: "GET", path: "/api/auth/me" },
  { method: "GET", path: "/api/connectors" },
  { method: "GET", path: "/api/connectors/installed" },
  { method: "POST", path: "/api/connectors/install" },
  { method: "GET", path: "/api/connectors/:id" },
  { method: "DELETE", path: "/api/connectors/:id" },
  { method: "GET", path: "/api/plugins" },
  { method: "POST", path: "/api/plugins" },
  { method: "PATCH", path: "/api/plugins/:id" },
  { method: "DELETE", path: "/api/plugins/:id" },
  { method: "POST", path: "/api/sandbox/exec" },
  { method: "POST", path: "/api/sandbox/read" },
  { method: "POST", path: "/api/sandbox/write" },
  { method: "POST", path: "/api/code/run" },
  { method: "POST", path: "/api/tools/execute" },
  { method: "POST", path: "/api/browser/markdown" },
  { method: "POST", path: "/api/browser/screenshot" },
  { method: "DELETE", path: "/api/projects/:id" },
];

const authPrefixMatch = source.match(/const AUTH_PREFIXES\s*=\s*\[([\s\S]*?)\];/);
if (!authPrefixMatch) {
  console.error("Unable to locate AUTH_PREFIXES in src/index.ts");
  process.exit(1);
}
const authPrefixes = [...authPrefixMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const gated = (p) => authPrefixes.some((prefix) => p === prefix || p.startsWith(prefix));

for (const prefix of requiredProtectedPrefixes) {
  if (!authPrefixes.includes(prefix)) fail(`Sensitive prefix missing from AUTH_PREFIXES: ${prefix}`);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
for (const route of restoredRoutes) {
  const concrete = route.path.replace("/:id", "/x");
  const matcher = route.path.endsWith("/:id")
    ? new RegExp(`path\\.startsWith\\("${esc(route.path.replace(":id", ""))}"\\)\\s*&&\\s*request\\.method === "${route.method}"`)
    : new RegExp(`path === "${esc(route.path)}"\\s*&&\\s*request\\.method === "${route.method}"`);
  if (!matcher.test(source)) fail(`Route missing from handleApi: ${route.method} ${route.path}`);
  if (route.public && gated(concrete)) fail(`Credential endpoint must stay public (not in AUTH_PREFIXES): ${route.path}`);
  if (!route.public && !gated(concrete)) fail(`Route not behind AUTH_PREFIXES: ${route.method} ${route.path}`);
}

// An account alone is not enough, so gated routes and WebSockets must check the owner's allow list, not just for a session.
if (!/!isAllowedEmail\(env, session\.email\)\) return json\([^)]*403/.test(source)) fail("accessDenied no longer checks the allow list");
if ((source.match(/await accessDenied\(request, env, path, rlH\); if \(denied\) return denied;/g) || []).length !== 2) fail("fetch() must call accessDenied for both the gated routes and the WebSocket upgrades");

// Voice and agent objects belong to one user; images are served to their owner only; accounts come only from the setup link.
if (/_AGENT\.idFromName\("/.test(source)) fail("An agent object is shared between users");
if (!/customMetadata\?\.userId !== user\.userId/.test(source)) fail("/api/images no longer checks who owns the file");
if (/registerUser\(/.test(source)) fail("src/index.ts creates accounts: only the setup link may");

// Brute-force protection: register/login get a dedicated, tighter bucket per network.
const limited = source.match(/const AUTH_RATE_LIMITED\s*=\s*\[([^\]]*)\]/);
for (const p of ["/api/auth/register", "/api/auth/login"]) {
  if (!limited || !limited[1].includes(`"${p}"`)) fail(`Auth rate limit does not cover ${p}`);
}
if (!/checkRateLimit\(env, clientIP, "auth"\)/.test(source)) fail("fetch() no longer applies the \"auth\" rate-limit bucket");
if (!/\bauth:\s*\{\s*maxRequests:/.test(readFileSync("src/rate-limit.ts", "utf8"))) fail("src/rate-limit.ts has no \"auth\" limit");

// Sandbox file routes must confine paths.
for (const route of ["/api/sandbox/read", "/api/sandbox/write"]) {
  const start = source.indexOf(`path === "${route}"`);
  const block = start >= 0 ? source.slice(start, start + 900) : "";
  if (!block.includes("assertSafeSandboxPath(")) fail(`${route} does not validate its path with assertSafeSandboxPath`);
}

// Grep proof: every SQL statement on mcp_connections or plugins carries user_id.
let scopedStatements = 0;
let sqlStatements = 0;
for (const file of readdirSync("src").filter((f) => f.endsWith(".ts"))) {
  const text = readFileSync(`src/${file}`, "utf8");
  for (const m of text.matchAll(/(["'`])((?:(?!\1)[^\n])*?\b(?:mcp_connections|plugins)\b(?:(?!\1)[^\n])*?)\1/g)) {
    const sql = m[2];
    if (!/^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql)) continue;
    sqlStatements++;
    if (!/\buser_id\b/.test(sql)) fail(`Unscoped SQL in src/${file}: ${sql}`);
    else scopedStatements++;
  }
}
if (sqlStatements === 0) fail("Found no mcp_connections/plugins SQL to verify; the scan pattern is probably broken");

// handleApi authenticates every API request before dispatching routes (RAG routes rely on it too).
const handleApiAuth = /async function handleApi\([\s\S]*?\{\s*\n?\s*const session = await authenticateRequest\(request, env\);/.test(source);
if (!handleApiAuth) {
  fail(`RAG route protection is not centralized in handleApi. Add ${ragRoutes.join(" and ")} to AUTH_PREFIXES or restore the unconditional handleApi authentication gate.`);
}

if (failures.length) {
  console.error("Security route guard failed:");
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}
console.log(`Security route guard passed (${restoredRoutes.length} restored routes, ${scopedStatements} user-scoped SQL statements).`);
