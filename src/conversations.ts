/** Saved conversations (D1): what /api/chat and the agent sockets remember about a chat, and the artifacts made in it. */
export interface Artifact { type: string; title?: string; content?: string; r2_key?: string; language?: string }
export interface Turn { role: "user" | "assistant"; content: string }

/** Turns the model is shown from earlier in a conversation. */
const CONTEXT_TURNS = 24;

/**
 * The most recent questions that got an answer, with their answers. A question without one (the model failed, the app
 * restarted, another tab is still waiting) stays visible in the history but is not put to the model a second time.
 */
export function answeredTurns<T extends { role: string; content: string }>(messages: T[]): Turn[] {
  const turns: Turn[] = [];
  messages.forEach((m, i) => {
    const next = messages[i + 1];
    if (m.role === "user" && next?.role === "assistant") turns.push({ role: "user", content: m.content }, { role: "assistant", content: next.content });
  });
  return turns.slice(-CONTEXT_TURNS);
}

/** Opens a chat's conversation, creating it on the first message. Null when the id belongs to somebody else. */
export async function openConversation(env: any, userId: string, id: string, agentType: string, firstMessage: string): Promise<Turn[] | null> {
  const title = firstMessage.replace(/\s+/g, " ").slice(0, 80);
  await env.DB.prepare("INSERT INTO conversations (id, agent_type, title, user_id) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING").bind(id, agentType, title, userId).run();
  if (!(await ownsConversation(env, userId, id))) return null;
  const rows = await env.DB.prepare("SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT ?").bind(id, CONTEXT_TURNS * 2 + 1).all();
  return answeredTurns((rows.results as Turn[]).reverse());
}

export async function ownsConversation(env: any, userId: string, id: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT id FROM conversations WHERE id = ? AND user_id = ?").bind(id, userId).first());
}

/** Saved before the model is asked, so a restart cannot lose the question. */
export async function saveQuestion(env: any, conversationId: string, content: string, agentType: string, model: string): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO messages (id, conversation_id, role, content, model, agent_type, tokens_in, tokens_out, latency_ms, artifacts) VALUES (?, ?, 'user', ?, ?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), conversationId, content, model, agentType, 0, 0, 0, null).run();
}

/** Saves an answer and what was made with it, all or nothing. */
export async function saveAnswer(env: any, userId: string, conversationId: string, agentType: string, answer: { text: string; model: string; artifacts: Artifact[]; usage: { input_tokens: number; output_tokens: number }; latency: number }): Promise<void> {
  const { text, model, artifacts, usage, latency } = answer;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO messages (id, conversation_id, role, content, model, agent_type, tokens_in, tokens_out, latency_ms, artifacts) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), conversationId, text, model, agentType, usage.input_tokens, usage.output_tokens, latency, artifacts.length ? JSON.stringify(artifacts) : null),
    ...artifacts.map((a) => env.DB.prepare(
      "INSERT INTO artifacts (id, conversation_id, type, title, language, content, r2_key, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(crypto.randomUUID(), conversationId, a.type || "code", a.title ?? null, a.language ?? null, a.content ?? null, a.r2_key ?? null, userId)),
    env.DB.prepare("UPDATE conversations SET updated_at = datetime('now') WHERE id = ?").bind(conversationId),
  ]);
}

/** Runs a save that must not cost the user their answer: a failure is logged and reported as false. */
export async function trySave(save: () => Promise<void>): Promise<boolean> {
  try {
    await save();
    return true;
  } catch (error) {
    console.error("Could not save the conversation:", error);
    return false;
  }
}
