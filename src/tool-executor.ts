import { MODELS, AGENT_MODELS, aiResponseText } from "./models";
import * as parse5 from "parse5";
import { assertPublicHttpUrl } from "./security";
import { searchOwnDocuments, storeDocument } from "./knowledge";
import type { Artifact } from "./conversations";
import { within } from "./within";

export interface ToolCallResult {
  result: string;
  data?: any;
  artifact?: Artifact;
}

const DELEGATE_PROMPTS: Record<string, string> = {
  builder: "You are Ana, a senior software architect. Produce a concrete implementation-oriented answer.",
  researcher: "You are Nova, a research agent. Distinguish facts from inference and cite uncertainty.",
  creative: "You are the Creative Agent. Produce a polished, constraint-faithful draft.",
  analyst: "You are Sirius, an analyst. Quantify tradeoffs and finish with a recommendation.",
};

/**
 * Executes a named tool with provided arguments, supporting web search, browser actions, code execution, and AI capabilities.
 * @param toolName Tool identifier
 * @param args Tool-specific arguments
 * @param env Environment bindings
 * @param ctx Optional context containing userId for authenticated operations
 * @returns Tool execution result with optional artifact
 */
export async function executeTool(toolName: string, args: any, env: any, ctx?: any): Promise<ToolCallResult> {
  switch (toolName) {
    case "web_search":
      return await webSearch(env, String(args?.query || "").trim());
    case "browser_navigate":
      return await browserFetchMarkdown(env, args.url);
    case "browser_screenshot":
      return await browserScreenshot(env, args.url, ctx?.userId);
    case "browser_extract":
      return await browserExtract(env, args.url, args.selector);
    case "browser_action":
      return { result: "browser_action is not implemented. Use browser_navigate, browser_extract, or browser_screenshot." };
    case "analyze_image": {
      // The vision model takes OpenAI-style content parts, and the image as a data URI rather than a link.
      const image = await fetchImageDataUri(args?.image_url);
      const r = await env.AI.run(MODELS.vision.fast, {
        messages: [{ role: "user", content: [{ type: "text", text: String(args?.question || "Describe this image.") }, { type: "image_url", image_url: { url: image } }] }],
        max_tokens: 2048,
      });
      const text = aiResponseText(r);
      if (!text) throw toolError("The vision model returned no answer. Try again or ask a shorter question.", 502);
      return { result: text };
    }
    case "generate_image": {
      const mm: Record<string, string> = {
        "flux-2-dev": MODELS.imageGen.flagship,
        "flux-2-klein-4b": MODELS.imageGen.fast,
        "flux-2-klein-9b": MODELS.imageGen.balanced,
        "flux-1-schnell": MODELS.imageGen.schnell,
        leonardo: MODELS.imageGen.leonardo,
        phoenix: MODELS.imageGen.phoenix,
      };
      const model = mm[args.model] || MODELS.imageGen.balanced;
      const prompt = String(args?.prompt || "").trim();
      if (!prompt) throw toolError("prompt required");
      const image = await mediaBytes(await env.AI.run(model, model.includes("/flux-2-") ? multipart({ prompt }) : { prompt }), "image");
      if (!image) throw toolError("The image model returned no picture. Try again or choose another model.", 502);
      const jpeg = image[0] === 0xff && image[1] === 0xd8;
      const key = `images/${Date.now()}-${crypto.randomUUID()}.${jpeg ? "jpg" : "png"}`;
      await env.BUCKET.put(key, image, ownedBy(ctx?.userId, jpeg ? "image/jpeg" : "image/png"));
      return { result: `Image saved: ${key}`, artifact: { type: "image", title: prompt, r2_key: key } };
    }
    case "search_knowledge": {
      if (!ctx?.userId) return { result: "Sign in to search your knowledge base." };
      const mine = (await searchOwnDocuments(env, ctx.userId, String(args?.query || ""))).filter((m) => m.score > 0.5).slice(0, 5);
      return { result: mine.map((m, i) => `[${i + 1}] ${m.metadata?.text ?? ""}`).join("\n\n") || "No relevant documents found." };
    }
    case "ai_search": {
      // The AI Search index is shared, so it is only offered to signed-in users, as on /api/ai-search.
      if (!ctx?.userId) return { result: "Sign in to use AI Search." };
      try {
        return { result: JSON.stringify(await env.AI_SEARCH.search({ query: args.query })) };
      } catch {
        return { result: "AI Search not configured." };
      }
    }
    case "ingest_document": {
      if (!ctx?.userId) return { result: "Sign in to add documents to your knowledge base." };
      if (typeof args?.text !== "string" || !args.text.trim()) throw toolError("text required");
      const id = await storeDocument(env, ctx.userId, { title: String(args.title || "Inline text").slice(0, 200), fileName: "inline.txt", source: "upload", body: args.text });
      return { result: `Document queued. ID: ${id}` };
    }
    case "create_artifact":
      return { result: `Artifact "${args.title}" created.`, artifact: { type: args.type, title: args.title, content: args.content, language: args.language } };
    case "translate": {
      const r = await env.AI.run(MODELS.translation, { text: args.text, target_lang: args.target_lang, source_lang: args.source_lang || "en" });
      return { result: (r as any).translated_text || JSON.stringify(r) };
    }
    case "text_to_speech": {
      const m = args.lang === "es" ? MODELS.tts.es : args.lang === "multi" ? MODELS.tts.multi : MODELS.tts.en;
      const text = String(args?.text || "").trim();
      if (!text) throw toolError("text required");
      const audio = await mediaBytes(await env.AI.run(m, { text }), "audio");
      if (!audio) throw toolError("The speech model returned no audio. Try again.", 502);
      const k = `audio/tts/${Date.now()}-${crypto.randomUUID()}.mp3`;
      await env.BUCKET.put(k, audio, ownedBy(ctx?.userId, "audio/mpeg"));
      return { result: `Audio saved: ${k}`, artifact: { type: "audio", title: text.slice(0, 80), r2_key: k } };
    }
    case "speech_to_text": {
      const safe = assertPublicHttpUrl(args.audio_url);
      const ar = await fetch(safe.toString(), { redirect: "manual", signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) }).catch(() => null);
      if (!ar?.ok) throw toolError("The audio could not be downloaded.", 502);
      const audio = await readUpTo(ar, MAX_AUDIO_BYTES);
      if (audio.cut) throw toolError("The audio is larger than 10 MB or stopped loading.");
      const r = await env.AI.run(MODELS.stt.batch, { audio: [...audio.bytes] });
      return { result: (r as any).text || JSON.stringify(r) };
    }
    case "save_memory": {
      if (!ctx?.storage) return { result: "Memory not available." };
      await ctx.storage.put(`memory:${args.key}`, args.value);
      return { result: `Memory saved: ${args.key}` };
    }
    case "get_memory": {
      if (ctx?.storage) {
        const v = await ctx.storage.get(`memory:${args.key}`);
        return { result: v || `No memory for: ${args.key}` };
      }
      return { result: "Memory not available." };
    }
    case "delegate_to_agent": {
      const agent = String(args.agent || "");
      const task = String(args.task || "").trim();
      if (!DELEGATE_PROMPTS[agent] || !task) return { result: "delegate_to_agent requires agent (builder|researcher|creative|analyst) and task." };
      const model = AGENT_MODELS[agent as keyof typeof AGENT_MODELS]?.primary || MODELS.chat.fast;
      const r = await env.AI.run(model, {
        messages: [
          { role: "system", content: DELEGATE_PROMPTS[agent] },
          { role: "user", content: task },
        ],
        max_tokens: 2048,
        temperature: 0.4,
      });
      return { result: aiResponseText(r) || JSON.stringify(r) };
    }
    case "run_code": {
      const { runCodeTool } = await import("./code-exec");
      if (!ctx?.userId) return { result: "Authentication required for code execution." };
      return await runCodeTool(args, env, ctx.userId);
    }
    default:
      return { result: `Unknown tool: ${toolName}` };
  }
}

/** Searches through Tavily's API (1,000 free searches a month). The key is the TAVILY_API_KEY secret. */
async function webSearch(env: any, query: string): Promise<ToolCallResult> {
  if (!query) throw toolError("query required");
  if (!env.TAVILY_API_KEY) throw toolError("Web search is not set up: the owner needs to add the TAVILY_API_KEY secret. browser_navigate can still open a known page.", 503);
  let response: Response, body: any;
  try {
    response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${String(env.TAVILY_API_KEY).trim()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: query.slice(0, 500), search_depth: "basic", max_results: 8 }),
      signal: AbortSignal.timeout(20_000),
    });
    body = await response.json().catch(() => null);
  } catch (error) {
    console.error("Web search request failed:", error);
    throw toolError("The search service did not answer. Try again in a moment.", 502);
  }
  if (response.status === 401) throw toolError("The search service rejected the TAVILY_API_KEY secret. The owner needs to replace it.", 502);
  if (response.status === 429) throw toolError("Too many searches at once. Try again in a minute.", 429);
  if (response.status === 432 || response.status === 433) throw toolError("This month's searches are used up. browser_navigate can still open a known page.", 429);
  if (!response.ok || !Array.isArray(body?.results)) {
    console.error("Web search failed:", response.status);
    throw toolError("The search service returned an error. Try again in a moment.", 502);
  }
  const line = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();
  const results = body.results.filter((r: any) => /^https?:\/\//.test(r?.url)).map((r: any, n: number) => `${n + 1}. ${line(r.title).slice(0, 200) || r.url}\n${r.url}\n${line(r.content).slice(0, 700)}`);
  return { result: results.join("\n\n").slice(0, 8000) || "No results found." };
}

/** Most seconds to wait for a web page, in the browser or as a plain download. */
const PAGE_TIMEOUT_MS = 20_000;
const MAX_PAGE_BYTES = 2_000_000;
const MAX_AUDIO_BYTES = 10_000_000;

/** A Browser Run quick action that gives up on a page that never finishes loading. */
export async function quickAction(env: any, kind: string, options: Record<string, unknown>): Promise<Response> {
  return within(PAGE_TIMEOUT_MS, env.BROWSER.quickAction(kind, options), () => toolError("The page took too long to load.", 504));
}

/** Reads a body up to a size. `cut` says that it was longer, or that it stopped arriving. */
async function readUpTo(response: Response, max: number): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0, cut = false;
  const reader = response.body?.getReader();
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value.subarray(0, max - size));
      size += value.byteLength;
      if (size > max) { cut = true; await reader.cancel(); break; }
    }
  } catch {
    cut = true;
  }
  return { bytes: new Uint8Array(await new Blob(chunks).arrayBuffer()), cut };
}

/** Picture or sound from a Workers AI answer, whose shape differs per model: { image } or { audio } in Base64, or the bytes themselves. */
async function mediaBytes(answer: any, field: "image" | "audio"): Promise<Uint8Array | null> {
  const media = answer?.[field] ?? answer;
  let bytes: Uint8Array | null = null;
  if (typeof media === "string") {
    try { bytes = Uint8Array.from(atob(media.replace(/^data:[^,]*,/, "")), (c) => c.charCodeAt(0)); } catch { return null; }
  } else if (media instanceof Uint8Array) bytes = media;
  else if (media instanceof ArrayBuffer) bytes = new Uint8Array(media);
  else if (media instanceof Response || media instanceof ReadableStream) bytes = new Uint8Array(await (media instanceof Response ? media : new Response(media)).arrayBuffer());
  return bytes?.length ? bytes : null;
}

/** The Flux 2 models take a form instead of a JSON object. */
function multipart(fields: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const body = new Response(form);
  return { multipart: { body: body.body, contentType: body.headers.get("Content-Type") } };
}

/** R2 options that record who a generated file belongs to. /api/images serves a file only to the user named here. */
function ownedBy(userId: string | undefined, contentType: string) {
  return { httpMetadata: { contentType }, customMetadata: userId ? { userId } : {} };
}

/** An error whose message is meant for the caller; `status` is what an HTTP route would answer. */
function toolError(message: string, status = 400): Error {
  return Object.assign(new Error(message), { status });
}

/** Quick Action markdown answers a JSON envelope { success, result }; return the markdown itself, null for an unsuccessful envelope.
 *  A body that is not JSON is taken as markdown already. */
export function markdownFromQuickAction(text: string): string | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }
  if (body && typeof body === "object" && !Array.isArray(body) && "success" in body) {
    const envelope = body as { success?: unknown; result?: unknown };
    return envelope.success === true && typeof envelope.result === "string" ? envelope.result : null;
  }
  return text;
}

const MAX_IMAGE_BYTES = 5_000_000;
const MAX_IMAGE_REDIRECTS = 3;

/** Downloads a public image and returns it as a data URI. Every redirect hop is checked like the first URL. */
export async function fetchImageDataUri(raw: unknown): Promise<string> {
  let url = assertPublicHttpUrl(raw);
  for (let hop = 0; ; hop++) {
    let r: Response;
    try {
      r = await fetch(url.toString(), { headers: { "User-Agent": "NexusAI/3.0", Accept: "image/*" }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw toolError("The image could not be downloaded.", 502);
    }
    const location = r.headers.get("Location");
    if (r.status >= 300 && r.status < 400 && location) {
      await r.body?.cancel();
      if (hop >= MAX_IMAGE_REDIRECTS) throw toolError("The image URL redirects too many times.");
      url = assertPublicHttpUrl(new URL(location, url).toString());
      continue;
    }
    const type = (r.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (!r.ok || !r.body || !/^image\/(png|jpeg|webp|gif)$/.test(type)) {
      await r.body?.cancel();
      throw toolError(r.ok ? "That URL is not a PNG, JPEG, WebP or GIF image." : `The image host answered ${r.status}.`);
    }
    let binary = "";
    let size = 0;
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_IMAGE_BYTES) throw toolError("The image is larger than 5 MB.");
      for (let i = 0; i < chunk.length; i += 8192) binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
    }
    return `data:${type};base64,${btoa(binary)}`;
  }
}

function stripDangerousBlocks(input: string): string {
  const document = parse5.parse(input) as any;
  const blocked = new Set(["script", "style", "noscript"]);

  const walk = (node: any): void => {
    if (!node || !Array.isArray(node.childNodes)) return;
    node.childNodes = node.childNodes.filter((child: any) => {
      const tagName = typeof child?.tagName === "string" ? child.tagName.toLowerCase() : "";
      return !blocked.has(tagName);
    });
    for (const child of node.childNodes) walk(child);
  };

  walk(document);
  return parse5.serialize(document);
}

async function browserFetchMarkdown(env: any, url: string): Promise<ToolCallResult> {
  const safe = assertPublicHttpUrl(url);
  let markdown: string | null = null;
  try {
    const r = await quickAction(env, "markdown", { url: safe.toString() });
    if (r.ok) markdown = markdownFromQuickAction(await r.text());
  } catch {
    // Fall through to a plain fetch below.
  }
  if (markdown !== null) return { result: markdown.slice(0, 8000) };
  {
    const r = await fetch(safe.toString(), { headers: { "User-Agent": "NexusAI/3.0" }, redirect: "manual", signal: AbortSignal.timeout(PAGE_TIMEOUT_MS) }).catch(() => null);
    if (!r) return { result: "The page did not load." };
    if (r.status >= 300 && r.status < 400) return { result: "Redirects are not followed." };
    const { bytes, cut } = await readUpTo(r, MAX_PAGE_BYTES);
    const sanitized = stripDangerousBlocks(new TextDecoder().decode(bytes));
    return { result: sanitized.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 8000) + (cut ? "\n(The page did not finish loading.)" : "") };
  }
}

async function browserScreenshot(env: any, url: string, userId?: string): Promise<ToolCallResult> {
  const safe = assertPublicHttpUrl(url);
  try {
    const r = await quickAction(env, "screenshot", { url: safe.toString() });
    if (!r.ok) return { result: "Failed to take screenshot." };
    const k = `screenshots/${Date.now()}-${Math.random().toString(36).slice(2)}.png`;
    await env.BUCKET.put(k, await r.arrayBuffer(), ownedBy(userId, "image/png"));
    return { result: `Screenshot saved: ${k}`, artifact: { type: "image", title: `Screenshot of ${safe.toString()}`, r2_key: k } };
  } catch {
    return { result: "Failed to take screenshot." };
  }
}

async function browserExtract(env: any, url: string, selector: string): Promise<ToolCallResult> {
  const safe = assertPublicHttpUrl(url);
  try {
    const r = await quickAction(env, "json", { url: safe.toString(), selector });
    return { result: (await r.text()).slice(0, 8000) };
  } catch {
    return { result: "Failed to extract." };
  }
}
