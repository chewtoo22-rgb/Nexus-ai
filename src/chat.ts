import type { Session } from "./auth";
import { openConversation, saveAnswer, saveQuestion, trySave, type Turn } from "./conversations";
import type { Env } from "./index";
import { resolveChatModel } from "./model-router";
import { parseJson } from "./security";
import { ChatError, imagesError, streamChat, type ChatAnswer, type ChatRequest } from "./streaming";

const PROMPTS = { nexus: "You are Nexus, a frontier-grade AI.", builder: "You are Ana, the autonomous Builder Agent.", researcher: "You are Nova, the autonomous Research Agent.", creative: "You are the Creative Agent.", analyst: "You are Sirius, Mission Control and the primary orchestrator." } as const;
const AGENTS: Record<string, keyof typeof PROMPTS> = { nexus: "nexus", builder: "builder", ana: "builder", researcher: "researcher", nova: "researcher", creative: "creative", analyst: "analyst", sirius: "analyst" };

type ChatBody = { message?: unknown; agent?: unknown; sessionId?: unknown; model?: unknown; images?: unknown; stream?: unknown };

/**
 * POST /api/chat. `sessionId` names the conversation: the same id continues it, a new one starts another.
 * With stream: true the answer arrives as server-sent events (token, tool_call, tool_result, artifact, then done or error);
 * without it, as one JSON object.
 */
export async function handleChat(request: Request, env: Env, ctx: ExecutionContext, user: Session, headers: Record<string, string>): Promise<Response> {
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers });
  const body = await parseJson<ChatBody>(request);
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return reply({ error: "message required" }, 400);
  if (message.length > 8000) return reply({ error: "message too long" }, 400);
  const agentName = body.agent || "nexus";
  if (typeof agentName !== "string" || !Object.hasOwn(AGENTS, agentName)) return reply({ error: "Unknown agent" }, 400);
  const sessionId = body.sessionId ?? crypto.randomUUID();
  if (typeof sessionId !== "string" || !/^[\w-]{8,64}$/.test(sessionId)) return reply({ error: "sessionId must be 8 to 64 letters, digits, - or _" }, 400);
  const badImages = imagesError(body.images);
  if (badImages) return reply({ error: badImages }, 400);

  const agentType = AGENTS[agentName];
  const images = body.images as string[] | undefined;
  const { model } = resolveChatModel({ agent: agentType, requestedModel: body.model, hasImages: !!images?.length });
  // A database that is down costs the memory of this chat, not the answer.
  let earlier: Turn[] | null = [];
  const remembered = await trySave(async () => { earlier = await openConversation(env, user.userId, sessionId, agentType, message); });
  if (!earlier) return reply({ error: "Conversation not found" }, 404);
  const asked = remembered && (await trySave(() => saveQuestion(env, sessionId, message, agentType, model)));

  /** Answers and saves. `saved: false` tells the page that the answer will be gone after a reload. */
  const answer = async (callbacks: Partial<ChatRequest>): Promise<ChatAnswer & { saved: boolean }> => {
    const started = Date.now();
    const result = await streamChat({ model, systemPrompt: PROMPTS[agentType], messages: [...earlier!, { role: "user", content: message, images }], agentType, env, userId: user.userId, ...callbacks });
    const saved = asked && (!result.text || (await trySave(() => saveAnswer(env, user.userId, sessionId, agentType, { ...result, latency: Date.now() - started }))));
    return { ...result, saved };
  };
  const done = ({ text, model: used, usage, incomplete, saved }: ChatAnswer & { saved: boolean }) => ({ content: text, model: used, usage, sessionId, ...(incomplete ? { incomplete } : {}), ...(saved ? {} : { saved }) });
  const failed = (error: unknown) => {
    if (error instanceof ChatError) return error.message;
    console.error("Chat failed:", error);
    return "Something went wrong while answering. Try again in a moment.";
  };

  if (!body.stream) {
    try {
      const result = await answer({ signal: request.signal });
      return reply({ ...done(result), artifacts: result.artifacts });
    } catch (error) {
      return reply({ error: failed(error) }, 502);
    }
  }

  const stopped = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (type: string, data: Record<string, unknown>) => {
        if (!stopped.signal.aborted) controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
      };
      const work = answer({
        signal: stopped.signal,
        onToken: (token) => send("token", { token }),
        onToolCall: (tool, args) => send("tool_call", { tool, args }),
        onToolResult: (tool, result) => send("tool_result", { tool, result }),
        onArtifact: (artifact) => send("artifact", { artifact }),
      }).then((result) => send("done", done(result)), (error) => send("error", { error: failed(error) })).finally(() => { if (!stopped.signal.aborted) controller.close(); });
      // Saving what was written so far has to outlive a page that was closed or stopped.
      ctx.waitUntil?.(work);
    },
    cancel() { stopped.abort(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", ...headers } });
}
