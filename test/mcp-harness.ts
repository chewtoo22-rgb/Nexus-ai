// Entry point for test/mcp.test.mjs only: the real Worker, with fakes for what Cloudflare cannot run locally
// (Workers AI, Browser Run, Vectorize) and for the few outside addresses the connector fetches.
import worker, { NexusMCP, RateLimiter } from "../src/index";
export { NexusMCP, RateLimiter };

const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
// Client ID Metadata Documents: the one Claude serves (read Dec 30, 2026), and one that, like ChatGPT's, offers two auth methods.
const CLIENTS: Record<string, unknown> = {
  "https://claude.ai/oauth/mcp-oauth-client-metadata": { client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata", client_name: "Claude", client_uri: "https://claude.ai", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"], response_types: ["code"], token_endpoint_auth_method: "none" },
  "https://chatgpt.com/oauth/client.json": { client_id: "https://chatgpt.com/oauth/client.json", client_name: "ChatGPT <b>", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], jwks_uri: "https://chatgpt.com/oauth/jwks.json" },
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url in CLIENTS) return Response.json(CLIENTS[url]);
  if (url === "https://img.example/cat.png") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
  if (url === "https://img.example/moved") return new Response(null, { status: 302, headers: { Location: "/cat.png" } });
  if (url === "https://img.example/inside") return new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest" } });
  if (url === "https://img.example/page") return new Response("<p>hi</p>", { headers: { "Content-Type": "text/html" } });
  if (url === "https://img.example/huge.png") return new Response(new Uint8Array(5_000_001), { headers: { "Content-Type": "image/png" } });
  if (url === "https://plain.example/") return new Response("<script>evil()</script><p>plain text</p>");
  if (url === "https://api.tavily.com/search") {
    const { query, ...options } = JSON.parse(String(init?.body));
    if (new Headers(init?.headers).get("Authorization") !== "Bearer tvly-test") return Response.json({ detail: { error: "Unauthorized tvly-wrong" } }, { status: 401 });
    if (query === "offline") throw new Error("connection lost");
    if (/^\d+$/.test(query)) return Response.json({ detail: { error: "raw upstream detail" } }, { status: Number(query) });
    if (query === "garbled") return new Response("<html>");
    if (query === "nothing") return Response.json({ results: [] });
    if (query === "long") return Response.json({ results: Array.from({ length: 20 }, (_, n) => ({ title: "t".repeat(999), url: `https://r.example/${n}`, content: "c".repeat(5000) })) });
    return Response.json({ results: [{ title: `About\n${query}`, url: "https://r.example/1", content: `one\n\ntwo ${JSON.stringify(options)}` }, { title: "bad", url: "javascript:alert(1)", content: "x" }, { title: "", url: "https://r.example/2", content: null }] });
  }
  throw new Error(`unexpected outbound fetch: ${url}`);
}) as typeof fetch;

const fakes = {
  AI: {
    run: async (model: string, input: any) => {
      if (model.includes("bge-")) return { data: [[1, 2, 3]] };
      if (model.includes("m2m100")) return { translated_text: `${input.source_lang}>${input.target_lang}:${input.text}` };
      const [question, image] = input.messages[0].content;
      return { choices: [{ message: { content: `${question.text}|${image.image_url.url}` } }] };
    },
  },
  BROWSER: {
    quickAction: async (_kind: string, { url }: { url: string }) => {
      if (url === "https://plain.example/") return Response.json({ success: false }, { status: 500 });
      return Response.json({ success: true, result: `# page ${url}` });
    },
  },
  VECTORIZE: { query: async () => ({ matches: [{ score: 0.9, metadata: { documentId: "doc-owner", text: "owner passage" } }, { score: 0.9, metadata: { documentId: "doc-other", text: "someone else's passage" } }] }) },
};

export default {
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Test control: change the allow list, or seed rows, without a redeploy.
    if (url.pathname === "/__test/sql") { const { sql, params } = await request.json<any>(); return Response.json((await env.DB.prepare(sql).bind(...params).all()).results); }
    if (url.pathname === "/__test/allow") { await env.CACHE.put("test:allow", await request.text()); return new Response("ok"); }
    if (url.pathname === "/__test/code") { await env.CACHE.put("test:code", await request.text()); return new Response("ok"); }
    if (url.pathname === "/__test/tavily") { await env.CACHE.put("test:tavily", await request.text()); return new Response("ok"); }
    const headers = new Headers(request.headers);
    if (headers.get("X-Test-IP")) headers.set("CF-Connecting-IP", headers.get("X-Test-IP")!);
    return worker.fetch(new Request(request, { headers }), { ...env, ...fakes, MCP_ALLOWED_EMAILS: (await env.CACHE.get("test:allow")) ?? undefined, MCP_SETUP_CODE: (await env.CACHE.get("test:code")) ?? undefined, TAVILY_API_KEY: (await env.CACHE.get("test:tavily")) ?? undefined }, ctx);
  },
};
