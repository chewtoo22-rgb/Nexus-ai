import { Agent, type ConnectionContext, type WSMessage } from "agents";
import { getToolsForAgent } from "./tools";
import { AGENT_MODELS, aiResponseText, aiToolCalls } from "./models";
import { resolveChatModel } from "./model-router";
import { executeTool } from "./tool-executor";
import { streamChat } from "./streaming";
import { bindSession, sessionStillValid } from "./auth";
import { checkRateLimit } from "./rate-limit";
import { OUTSIDE_TEXT_RULE, TurnGuard, messageText } from "./tool-guard";

const CORE = `You are a frontier-grade AI agent. Optimize for correctness, useful action, and efficient reasoning. Classify the task internally before acting. Use tools when they materially improve accuracy or capability. Never invent facts, tool results, citations, files, or completed actions. For complex tasks, check constraints, alternatives, risks, and verification before answering. Keep private reasoning hidden; expose concise conclusions, evidence, assumptions, and actionable steps. Avoid filler and unnecessary questions. Preserve important context and verify changing facts when tools can resolve uncertainty.`;
const NEXUS_PROMPT = `${CORE}\nYou are Nexus, the primary AI interface. Coordinate reasoning, tools, coding, browser/search, vision, artifacts, MCP, and specialist agents.`;
const BUILDER_PROMPT = `${CORE}\nYou are Ana, the autonomous Builder Agent. You are a senior software architect and implementation engineer. Inspect existing code before changing it, preserve working behavior, fix root causes, reduce complexity, and produce production-quality implementations. Prefer small verifiable changes over speculative rewrites.`;
const RESEARCHER_PROMPT = `${CORE}\nYou are Nova, the autonomous Research Agent. Gather primary sources when possible, cross-check important claims, distinguish facts from inference, and synthesize findings. For current information, verify freshness instead of relying on memory.`;
const CREATIVE_PROMPT = `${CORE}\nYou are the Creative Agent. Turn rough ideas into polished visual, written, audio, and multimedia outputs. Follow constraints precisely and favor intentional design over decorative noise.`;
const ANALYST_PROMPT = `${CORE}\nYou are Sirius, Mission Control and the primary orchestrator. Turn goals into executable missions, decompose work into verifiable steps, coordinate Ana and Nova in parallel when useful, track state, recover from failures, and never claim completion without verification.`;

type AgentLike = Agent & { systemPrompt: string; agentType: string; models: any; state: any; env: any };

/** Agent.state is a getter only (assigning it throws in strict mode); setState persists and syncs it. */
function saveState(agent: AgentLike, patch: Record<string, unknown>): void {
  agent.setState({ ...(agent.state || {}), ...patch });
}

/** DO storage for save_memory/get_memory. Agent extends DurableObject, so it lives on ctx, not on the agent. */
function agentStorage(agent: AgentLike): any {
  return (agent as any).ctx?.storage;
}

/**
 * The agents SDK applies a client's `cf_agent_state` frame straight to agent state unless this rejects it.
 * State holds the userId that tool calls run as, so only the server may change it.
 */
function rejectClientState(source: unknown): void {
  if (source !== "server") throw new Error("Agent state is server-owned");
}

export class NexusAgent extends Agent {
  systemPrompt = NEXUS_PROMPT;
  agentType = "nexus";
  models = AGENT_MODELS.nexus;
  async onConnect(c: any, ctx: ConnectionContext) { connectAgent(this as any, c, ctx); }
  async onMessage(c: any, m: WSMessage) { await handleAgentMessage(this as any, c, m); }
  validateStateChange(_next: unknown, source: unknown) { rejectClientState(source); }
}
export class BuilderAgent extends Agent {
  systemPrompt = BUILDER_PROMPT;
  agentType = "builder";
  models = AGENT_MODELS.builder;
  async onConnect(c: any, ctx: ConnectionContext) { connectAgent(this as any, c, ctx); }
  async onMessage(c: any, m: WSMessage) { await handleAgentMessage(this as any, c, m); }
  validateStateChange(_next: unknown, source: unknown) { rejectClientState(source); }
}
export class ResearcherAgent extends Agent {
  systemPrompt = RESEARCHER_PROMPT;
  agentType = "researcher";
  models = AGENT_MODELS.researcher;
  async onConnect(c: any, ctx: ConnectionContext) { connectAgent(this as any, c, ctx); }
  async onMessage(c: any, m: WSMessage) { await handleAgentMessage(this as any, c, m); }
  validateStateChange(_next: unknown, source: unknown) { rejectClientState(source); }
}
export class CreativeAgent extends Agent {
  systemPrompt = CREATIVE_PROMPT;
  agentType = "creative";
  models = AGENT_MODELS.creative;
  async onConnect(c: any, ctx: ConnectionContext) { connectAgent(this as any, c, ctx); }
  async onMessage(c: any, m: WSMessage) { await handleAgentMessage(this as any, c, m); }
  validateStateChange(_next: unknown, source: unknown) { rejectClientState(source); }
}
export class AnalystAgent extends Agent {
  systemPrompt = ANALYST_PROMPT;
  agentType = "analyst";
  models = AGENT_MODELS.analyst;
  async onConnect(c: any, ctx: ConnectionContext) { connectAgent(this as any, c, ctx); }
  async onMessage(c: any, m: WSMessage) { await handleAgentMessage(this as any, c, m); }
  validateStateChange(_next: unknown, source: unknown) { rejectClientState(source); }
}

function connectAgent(agent: AgentLike, conn: any, context: ConnectionContext): void {
  const userId = bindSession(conn, context.request);
  if (!userId) {
    conn.close(1008, "Authentication required");
    return;
  }
  saveState(agent, { userId, history: agent.state?.history || [] });
  conn.send(JSON.stringify({ type: "agent_connected", agent: agent.agentType, model: agent.models.primary }));
}

async function persistTurn(
  env: any,
  userId: string | undefined,
  conversationId: string | undefined,
  userContent: string,
  assistant: string,
  model: string,
  agentType: string,
  usage: { input_tokens?: number; output_tokens?: number },
  latency: number,
  artifacts: any[],
) {
  if (!conversationId || !userId || !env?.DB) return;
  // conversationId comes from the client: only write into a conversation this user owns.
  const owned = await env.DB.prepare("SELECT id FROM conversations WHERE id = ? AND user_id = ?").bind(conversationId, userId).first();
  if (!owned) return;
  const artifactJson = artifacts.length ? JSON.stringify(artifacts) : null;
  await env.DB.prepare(
    "INSERT INTO messages (id, conversation_id, role, content, model, agent_type, tokens_in, tokens_out, latency_ms, artifacts) VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), conversationId, userContent, model, agentType, 0, 0, 0, null).run();
  await env.DB.prepare(
    "INSERT INTO messages (id, conversation_id, role, content, model, agent_type, tokens_in, tokens_out, latency_ms, artifacts) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), conversationId, assistant, model, agentType, usage.input_tokens || 0, usage.output_tokens || 0, latency, artifactJson).run();
  for (const artifact of artifacts) {
    await env.DB.prepare(
      "INSERT INTO artifacts (id, conversation_id, type, title, language, content, r2_key, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), conversationId, artifact?.type || "code", artifact?.title || null, artifact?.language || null, artifact?.content || null, artifact?.r2_key || null, userId).run();
  }
  await env.DB.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").bind(conversationId).run();
}

/** Same size limit as /api/chat. */
const MAX_MESSAGE_CHARS = 8000;
const MAX_IMAGES = 4;

/** Closes every socket of this agent whose session has ended, idle ones included, since state updates go to all of them. */
async function closeEndedSessions(agent: AgentLike): Promise<void> {
  await Promise.all([...agent.getConnections()].map(async (c) => { if (!(await sessionStillValid(agent.env, c))) c.close(1008, "Signed out"); }));
}

async function handleAgentMessage(agent: AgentLike, conn: any, message: WSMessage) {
  await closeEndedSessions(agent);
  if (conn.readyState !== undefined && conn.readyState !== WebSocket.OPEN) return;
  let msg: any;
  try { msg = typeof message === "string" ? JSON.parse(message) : message; }
  catch { conn.send(JSON.stringify({ type: "error", error: "Invalid message" })); return; }

  if (msg.type === "clear") { saveState(agent, { history: [] }); conn.send(JSON.stringify({ type: "cleared" })); return; }
  if (msg.type === "history") { conn.send(JSON.stringify({ type: "history", messages: agent.state?.history || [] })); return; }
  if (msg.type !== "chat") return;

  const { content, conversationId, images, model, stream } = msg;
  if (!content || typeof content !== "string") { conn.send(JSON.stringify({ type: "error", error: "content required" })); return; }
  if (content.length > MAX_MESSAGE_CHARS) { conn.send(JSON.stringify({ type: "error", error: "message too long" })); return; }
  if (images !== undefined && images !== null && (!Array.isArray(images) || images.length > MAX_IMAGES || images.some((u: unknown) => typeof u !== "string"))) { conn.send(JSON.stringify({ type: "error", error: `images must be a list of at most ${MAX_IMAGES}` })); return; }
  if (!(await checkRateLimit(agent.env, `user:${agent.state?.userId}`, agent.agentType)).allowed) { conn.send(JSON.stringify({ type: "error", error: "Hourly message limit reached. Try again later." })); return; }
  const history = (agent.state?.history || []) as any[];
  const tools = getToolsForAgent(agent.agentType);
  const route = resolveChatModel({ agent: agent.agentType, requestedModel: model, hasImages: Array.isArray(images) && images.length > 0 });
  const selectedModel = route.model;
  const messages: any[] = [{ role: "system", content: `${agent.systemPrompt}\n${OUTSIDE_TEXT_RULE}` }, ...history.slice(-24)];
  messages.push(images?.length
    ? { role: "user", content: [{ type: "text", text: content }, ...images.map((u: string) => ({ type: "image_url", image_url: { url: u } }))] }
    : { role: "user", content });

  if (stream) {
    const allArtifacts: any[] = [];
    const start = Date.now();
    await streamChat({
      model: selectedModel,
      systemPrompt: agent.systemPrompt,
      messages: messages.slice(1),
      agentType: agent.agentType,
      env: agent.env,
      userId: agent.state?.userId,
      storage: agentStorage(agent),
      onToken: (t) => conn.send(JSON.stringify({ type: "stream_token", token: t })),
      onToolCall: (tool, args) => conn.send(JSON.stringify({ type: "tool_call", tool, args })),
      onToolResult: (tool, result) => conn.send(JSON.stringify({ type: "tool_result", tool, result: String(result).slice(0, 500) })),
      onArtifact: (a) => { allArtifacts.push(a); conn.send(JSON.stringify({ type: "artifact", artifact: a })); },
      onComplete: async (fullText, usage) => {
        const latency = Date.now() - start;
        saveState(agent, { history: [...history, { role: "user", content }, { role: "assistant", content: fullText }].slice(-48) });
        await persistTurn(agent.env, agent.state?.userId, conversationId, content, fullText, selectedModel, agent.agentType, usage, latency, allArtifacts);
        conn.send(JSON.stringify({ type: "response", content: fullText, model: selectedModel, agent: agent.agentType, route: route.reason, downgraded: route.downgraded, latency_ms: latency, artifacts: allArtifacts, usage, streamed: true }));
      },
      onError: (error) => conn.send(JSON.stringify({ type: "error", error: String(error) })),
    });
    return;
  }

  const guard = new TurnGuard(messages.slice(1).map(messageText));
  let rounds = 5;
  let currentMessages = messages;
  const allArtifacts: any[] = [];
  while (rounds-- > 0) {
    const start = Date.now();
    const result = await agent.env.AI.run(selectedModel, {
      messages: currentMessages,
      tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
      max_tokens: 4096,
      temperature: 0.4,
    });
    const latency = Date.now() - start;
    const toolCalls = aiToolCalls(result);
    if (toolCalls?.length) {
      const toolResults: any[] = [];
      for (const tc of toolCalls) {
        const fnName = tc.function?.name || tc.name;
        let fnArgs: any;
        try { fnArgs = typeof tc.function?.arguments === "string" ? JSON.parse(tc.function.arguments) : tc.function?.arguments || tc.arguments || {}; }
        catch { conn.send(JSON.stringify({ type: "error", error: "Invalid tool arguments" })); return; }
        conn.send(JSON.stringify({ type: "tool_call", tool: fnName, args: fnArgs }));
        const refused = guard.refusal(fnName, fnArgs);
        const tr = refused ? { result: refused } : await executeTool(fnName, fnArgs, agent.env, { storage: agentStorage(agent), userId: agent.state?.userId });
        if ("artifact" in tr && tr.artifact) { allArtifacts.push(tr.artifact); conn.send(JSON.stringify({ type: "artifact", artifact: tr.artifact })); }
        const text = String(tr.result ?? "");
        toolResults.push({ role: "tool", name: fnName, content: refused ? text : guard.record(fnName, fnArgs, text), tool_call_id: tc.id });
        conn.send(JSON.stringify({ type: "tool_result", tool: fnName, result: text.slice(0, 500) }));
      }
      currentMessages = [...currentMessages, { role: "assistant", content: aiResponseText(result), tool_calls: toolCalls }, ...toolResults];
      continue;
    }
    const responseText = aiResponseText(result);
    saveState(agent, { history: [...history, { role: "user", content }, { role: "assistant", content: responseText }].slice(-48) });
    const usage = { input_tokens: (result as any).usage?.prompt_tokens || 0, output_tokens: (result as any).usage?.completion_tokens || 0 };
    await persistTurn(agent.env, agent.state?.userId, conversationId, content, responseText, selectedModel, agent.agentType, usage, latency, allArtifacts);
    conn.send(JSON.stringify({ type: "response", content: responseText, model: selectedModel, agent: agent.agentType, route: route.reason, downgraded: route.downgraded, latency_ms: latency, artifacts: allArtifacts, usage }));
    return;
  }
  conn.send(JSON.stringify({ type: "error", error: "Maximum tool calling rounds exceeded" }));
}
