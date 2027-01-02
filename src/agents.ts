import { Agent, type ConnectionContext, type WSMessage } from "agents";
import { AGENT_MODELS } from "./models";
import { resolveChatModel } from "./model-router";
import { ChatError, imagesError, streamChat } from "./streaming";
import { bindSession, sessionStillValid } from "./auth";
import { checkRateLimit } from "./rate-limit";
import { answeredTurns, ownsConversation, saveAnswer, saveQuestion, trySave, type Turn } from "./conversations";

const CORE = `You are a frontier-grade AI agent. Optimize for correctness, useful action, and efficient reasoning. Classify the task internally before acting. Use tools when they materially improve accuracy or capability. Never invent facts, tool results, citations, files, or completed actions. For complex tasks, check constraints, alternatives, risks, and verification before answering. Keep private reasoning hidden; expose concise conclusions, evidence, assumptions, and actionable steps. Avoid filler and unnecessary questions. Preserve important context and verify changing facts when tools can resolve uncertainty.`;
const NEXUS_PROMPT = `${CORE}\nYou are Nexus, the primary AI interface. Coordinate reasoning, tools, coding, browser/search, vision, artifacts, MCP, and specialist agents.`;
const BUILDER_PROMPT = `${CORE}\nYou are Ana, the autonomous Builder Agent. You are a senior software architect and implementation engineer. Inspect existing code before changing it, preserve working behavior, fix root causes, reduce complexity, and produce production-quality implementations. Prefer small verifiable changes over speculative rewrites.`;
const RESEARCHER_PROMPT = `${CORE}\nYou are Nova, the autonomous Research Agent. Gather primary sources when possible, cross-check important claims, distinguish facts from inference, and synthesize findings. For current information, verify freshness instead of relying on memory.`;
const CREATIVE_PROMPT = `${CORE}\nYou are the Creative Agent. Turn rough ideas into polished visual, written, audio, and multimedia outputs. Follow constraints precisely and favor intentional design over decorative noise.`;
const ANALYST_PROMPT = `${CORE}\nYou are Sirius, Mission Control and the primary orchestrator. Turn goals into executable missions, decompose work into verifiable steps, coordinate Ana and Nova in parallel when useful, track state, recover from failures, and never claim completion without verification.`;

type AgentLike = Agent & { systemPrompt: string; agentType: string; models: any; state: any; env: any };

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
  // Conversations from before history moved out of agent state.
  const old = agent.state?.history;
  if (old?.length && !readHistory(agent).length) writeHistory(agent, old.map((m: Turn) => ({ id: crypto.randomUUID(), role: m.role, content: m.content })));
  if (old || agent.state?.userId !== userId) agent.setState({ userId });
  conn.send(JSON.stringify({ type: "agent_connected", agent: agent.agentType, model: agent.models.primary }));
}

interface HistoryEntry extends Turn { id: string }
const HISTORY_KEY = "chat:history";
const MAX_HISTORY = 48;

/** The conversation lives in the object's own storage, not in agent state, because state is sent to every open tab on each change. */
function readHistory(agent: AgentLike): HistoryEntry[] {
  return agentStorage(agent).kv.get(HISTORY_KEY) ?? [];
}

function writeHistory(agent: AgentLike, history: HistoryEntry[]): void {
  agentStorage(agent).kv.put(HISTORY_KEY, history.slice(-MAX_HISTORY));
}

/** Puts an answer right after its question. Read and written in one step, so two tabs cannot overwrite each other; after a Clear the question is gone and the answer is not kept. */
function recordAnswer(agent: AgentLike, questionId: string, content: string): void {
  const history = readHistory(agent);
  const at = history.findIndex((entry) => entry.id === questionId);
  if (at < 0) return;
  history.splice(at + 1, 0, { id: crypto.randomUUID(), role: "assistant", content });
  writeHistory(agent, history);
}

/** Same size limit as /api/chat. */
const MAX_MESSAGE_CHARS = 8000;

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

  const send = (data: Record<string, unknown>) => { try { conn.send(JSON.stringify(data)); } catch { /* the tab is gone; the answer is still saved */ } };
  if (msg?.type === "clear") { writeHistory(agent, []); send({ type: "cleared" }); return; }
  if (msg?.type === "history") { send({ type: "history", messages: readHistory(agent).map(({ role, content }) => ({ role, content })) }); return; }
  if (msg?.type !== "chat") return;

  const { content, conversationId, images, model, stream } = msg;
  if (!content || typeof content !== "string") return send({ type: "error", error: "content required" });
  if (content.length > MAX_MESSAGE_CHARS) return send({ type: "error", error: "message too long" });
  const badImages = imagesError(images);
  if (badImages) return send({ type: "error", error: badImages });
  const userId: string = agent.state.userId;
  if (!(await checkRateLimit(agent.env, `user:${userId}`, agent.agentType)).allowed) return send({ type: "error", error: "Hourly message limit reached. Try again later." });

  const route = resolveChatModel({ agent: agent.agentType, requestedModel: model, hasImages: images?.length > 0 });
  const started = Date.now();
  const earlier = answeredTurns(readHistory(agent));
  const question: HistoryEntry = { id: crypto.randomUUID(), role: "user", content };
  writeHistory(agent, [...readHistory(agent), question]);
  // conversationId comes from the client: only write into a conversation this user owns.
  let keep = false;
  const asked = !conversationId || (await trySave(async () => {
    keep = typeof conversationId === "string" && (await ownsConversation(agent.env, userId, conversationId));
    if (keep) await saveQuestion(agent.env, conversationId, content, agent.agentType, route.model);
  }));
  try {
    const answer = await streamChat({
      model: route.model,
      systemPrompt: agent.systemPrompt,
      messages: [...earlier, { role: "user", content, images }],
      agentType: agent.agentType,
      env: agent.env,
      userId,
      storage: agentStorage(agent),
      onToken: stream ? (token) => send({ type: "stream_token", token }) : undefined,
      onToolCall: (tool, args) => send({ type: "tool_call", tool, args }),
      onToolResult: (tool, result) => send({ type: "tool_result", tool, result }),
      onArtifact: (artifact) => send({ type: "artifact", artifact }),
    });
    const latency = Date.now() - started;
    recordAnswer(agent, question.id, answer.text);
    const saved = asked && (!keep || (await trySave(() => saveAnswer(agent.env, userId, conversationId, agent.agentType, { ...answer, latency }))));
    send({ type: "response", content: answer.text, model: answer.model, agent: agent.agentType, route: answer.model === route.model ? route.reason : "fallback", downgraded: route.downgraded, latency_ms: latency, artifacts: answer.artifacts, usage: answer.usage, ...(stream ? { streamed: true } : {}), ...(answer.incomplete ? { incomplete: answer.incomplete } : {}), ...(saved ? {} : { saved }) });
  } catch (error) {
    if (!(error instanceof ChatError)) console.error("Agent message failed:", error);
    send({ type: "error", error: error instanceof ChatError ? error.message : "Something went wrong while answering. Try again in a moment." });
  }
}
