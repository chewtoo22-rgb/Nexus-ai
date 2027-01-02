import { jsonSchema, stepCountIs, streamText, tool, type ModelMessage } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import type { Artifact } from "./conversations";
import { aiResponseText } from "./models";
import { fallbackModel } from "./model-router";
import { executeTool, fetchImageDataUri } from "./tool-executor";
import { OUTSIDE_TEXT_RULE, TurnGuard } from "./tool-guard";
import { getToolsForAgent } from "./tools";
import { within } from "./within";

/** Most model turns a single chat request may take while it calls tools. */
export const MAX_TOOL_STEPS = 5;
/** How long a model may send nothing at all before it counts as stalled. Time spent in tools does not count. */
const MODEL_IDLE_MS = 45_000;
const TOOL_TIMEOUT_MS = 90_000;

export interface ChatMessage { role: "user" | "assistant"; content: string; /** Web addresses or data: URIs */ images?: string[] }

export interface ChatRequest {
  model: string;
  systemPrompt: string;
  messages: ChatMessage[];
  agentType: string;
  env: any;
  userId?: string;
  /** Durable Object storage for save_memory/get_memory; absent on the stateless /api/chat path. */
  storage?: any;
  /** Aborted when the user stops the answer or goes away. */
  signal?: AbortSignal;
  onToken?: (t: string) => void;
  onToolCall?: (tool: string, args: any) => void;
  onToolResult?: (tool: string, result: string) => void;
  onArtifact?: (a: Artifact) => void;
}

export interface ChatAnswer {
  text: string;
  /** The model that answered, which is the fallback when the first one failed. */
  model: string;
  artifacts: Artifact[];
  usage: { input_tokens: number; output_tokens: number };
  /** Set when the text is not the whole answer: the token limit, a lost model connection, or the user's Stop. */
  incomplete?: "length" | "interrupted" | "stopped";
}

class ModelStalled extends Error {}
class Stopped extends Error {}
/** A failure whose message is written for the user. */
export class ChatError extends Error {}

/**
 * Answers one message, running tools as the model asks for them.
 * A model that fails before writing anything is replaced by the agent's fallback model. Once text has gone out it is kept,
 * and the answer is marked incomplete instead. Throws a ChatError when no model answers.
 */
export async function streamChat(config: ChatRequest): Promise<ChatAnswer> {
  const system = `${config.systemPrompt}\n${OUTSIDE_TEXT_RULE}`;
  const guard = new TurnGuard(config.messages.map((m) => m.content));
  const messages = await withImages(config.messages);
  const workersai = createWorkersAI({ binding: config.env.AI });
  const artifacts: Artifact[] = [];
  /** What each tool returned: as the page shows it, and as the model gets it. */
  const shown = new Map<string, string>();
  const toolTexts: string[] = [];
  let text = "";

  const attempt = async (model: string): Promise<ChatAnswer> => {
    const abort = new AbortController();
    const watch = watchdog(config.signal, abort);
    let usage = { input_tokens: 0, output_tokens: 0 };
    let finish = "";
    try {
      const result = streamText({
        model: workersai(model),
        system,
        messages: messages.map(toSdkMessage),
        // Tools carry execute() so the SDK feeds each result back to the model for the next step,
        // instead of the model never seeing what its tool call returned.
        tools: Object.fromEntries(getToolsForAgent(config.agentType).map((t) => [t.name, tool({
          description: t.description,
          inputSchema: jsonSchema(t.parameters),
          execute: async (input: unknown, { toolCallId }) => {
            const refused = guard.refusal(t.name, input);
            if (refused) return refused;
            watch.pause();
            try {
              const tr = await within(TOOL_TIMEOUT_MS, executeTool(t.name, input ?? {}, config.env, { userId: config.userId, storage: config.storage }), () => new Error(`${t.name} took too long and was given up.`));
              if (tr.artifact) { artifacts.push(tr.artifact); config.onArtifact?.(tr.artifact); }
              const plain = String(tr.result ?? "");
              shown.set(toolCallId, plain);
              const forModel = guard.record(t.name, input, plain);
              toolTexts.push(`${t.name}: ${forModel}`);
              return forModel;
            } finally {
              watch.resume();
            }
          },
        })])),
        stopWhen: stepCountIs(MAX_TOOL_STEPS),
        // On the last allowed step, offer no tools, so the model has to answer with what it has
        // rather than make a call whose result it would never see (which ended in an empty reply).
        prepareStep: ({ stepNumber }) => (stepNumber >= MAX_TOOL_STEPS - 1 ? { activeTools: [] } : undefined),
        maxOutputTokens: 4096,
        temperature: 0.7,
        maxRetries: 0, // the fallback model is the retry
        abortSignal: abort.signal,
        onError: () => {}, // errors arrive as stream parts below
      });
      const parts = result.fullStream[Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([parts.next(), watch.expired]);
        if (next.done) break;
        watch.touch();
        const part = next.value as any;
        switch (part.type) {
          case "text-delta":
            text += part.text ?? "";
            config.onToken?.(part.text ?? "");
            break;
          case "tool-call":
            config.onToolCall?.(part.toolName, part.input ?? {});
            break;
          case "tool-result":
            config.onToolResult?.(part.toolName, String(shown.get(part.toolCallId) ?? part.output ?? "").slice(0, 500));
            break;
          case "tool-error":
            // A throwing execute() comes back as tool-error; the SDK hands the error to the model,
            // and the client still gets a tool_result so its tool call doesn't hang.
            config.onToolResult?.(part.toolName, `Error: ${part.error instanceof Error ? part.error.message : String(part.error)}`.slice(0, 500));
            break;
          case "error":
            throw part.error;
          case "abort":
            throw new ModelStalled("aborted");
          case "finish":
            finish = part.finishReason;
            usage = { input_tokens: part.totalUsage?.inputTokens || 0, output_tokens: part.totalUsage?.outputTokens || 0 };
            break;
        }
      }
      // The provider reports a model connection that died before its end marker as "error".
      if (finish === "error") throw new Error("The model's answer broke off.");
    } finally {
      watch.end();
    }
    if (!text.trim()) throw new Error("The model answered with nothing.");
    return { text, model, artifacts, usage, ...(finish === "length" ? { incomplete: "length" as const } : {}) };
  };

  /** One plain call without streaming or tools, for when the streamed attempts failed. Tool results so far are passed along. */
  const plainAttempt = async (model: string): Promise<ChatAnswer> => {
    const watch = watchdog(config.signal, new AbortController());
    try {
      const extra = toolTexts.length ? [{ role: "user", content: `Tool results for answering my last message:\n\n${toolTexts.join("\n\n")}` }] : [];
      const result: any = await Promise.race([
        config.env.AI.run(model, { messages: [{ role: "system", content: system }, ...messages.map(toWorkersMessage), ...extra], max_tokens: 4096, temperature: 0.7 }),
        watch.expired,
      ]);
      text = aiResponseText(result);
      if (!text.trim()) throw new Error("The model answered with nothing.");
      config.onToken?.(text);
      return { text, model, artifacts, usage: { input_tokens: result.usage?.prompt_tokens || 0, output_tokens: result.usage?.completion_tokens || 0 }, ...(result.choices?.[0]?.finish_reason === "length" ? { incomplete: "length" as const } : {}) };
    } finally {
      watch.end();
    }
  };

  const fallback = fallbackModel(config.agentType, config.model, messages.some((m) => m.images?.length));
  let failure: unknown;
  for (const [run, model] of [[attempt, config.model], [attempt, fallback], [plainAttempt, fallback]] as const) {
    // Tools that already ran are not run again, and two stalled models in a row are enough waiting.
    if (failure && run === attempt && toolTexts.length) continue;
    if (run === plainAttempt && failure instanceof ModelStalled && !toolTexts.length) break;
    try {
      return await run(model);
    } catch (error) {
      if (error instanceof Stopped) return { text, model, artifacts, usage: { input_tokens: 0, output_tokens: 0 }, incomplete: "stopped" };
      console.error(`Chat model ${model} failed:`, error);
      if (text.trim()) return { text, model, artifacts, usage: { input_tokens: 0, output_tokens: 0 }, incomplete: "interrupted" };
      text = "";
      failure = error;
    }
  }
  throw new ChatError(failure instanceof ModelStalled ? "The AI model took too long to answer. Try again in a moment." : "The AI model could not answer. Try again in a moment.");
}

/** `expired` rejects when the model has been silent for MODEL_IDLE_MS, or at once when the user stops the answer. */
function watchdog(user: AbortSignal | undefined, abort: AbortController) {
  let timer: number | null = null;
  let paused = 0;
  let fail!: (error: Error) => void;
  const expired = new Promise<never>((_, reject) => { fail = (error) => { reject(error); abort.abort(); }; });
  expired.catch(() => {}); // it may fire between two reads
  const stop = () => fail(new Stopped());
  const touch = () => {
    clearTimeout(timer);
    if (!paused) timer = setTimeout(() => fail(new ModelStalled("The model went silent.")), MODEL_IDLE_MS);
  };
  if (user?.aborted) stop(); else user?.addEventListener("abort", stop);
  touch();
  return {
    expired,
    touch,
    pause: () => { paused++; clearTimeout(timer); },
    resume: () => { paused--; touch(); },
    end: () => { clearTimeout(timer); paused++; user?.removeEventListener("abort", stop); },
  };
}

/** Models take images as data, not links, so links are fetched here, where local addresses are refused. */
async function withImages(messages: ChatMessage[]): Promise<ChatMessage[]> {
  try {
    return await Promise.all(messages.map(async (m) => (m.images?.length ? { ...m, images: await Promise.all(m.images.map((src) => (/^data:image\/(png|jpeg|webp|gif);base64,/.test(src) ? src : fetchImageDataUri(src)))) } : m)));
  } catch (error) {
    throw new ChatError(`An image could not be used. ${(error as Error).message}`);
  }
}

function toSdkMessage(m: ChatMessage): ModelMessage {
  if (m.role === "assistant" || !m.images?.length) return { role: m.role, content: m.content } as ModelMessage;
  return { role: "user", content: [{ type: "text", text: m.content }, ...m.images.map((uri) => ({ type: "image" as const, image: uri.slice(uri.indexOf(",") + 1), mediaType: uri.slice(5, uri.indexOf(";")) }))] };
}

function toWorkersMessage(m: ChatMessage): unknown {
  return m.images?.length ? { role: m.role, content: [{ type: "text", text: m.content }, ...m.images.map((url) => ({ type: "image_url", image_url: { url } }))] } : { role: m.role, content: m.content };
}

const MAX_IMAGES = 4;
/** Why a client's `images` field cannot be used, or null. */
export function imagesError(images: unknown): string | null {
  if (images === undefined || images === null) return null;
  return Array.isArray(images) && images.length <= MAX_IMAGES && images.every((u) => typeof u === "string") ? null : `images must be a list of at most ${MAX_IMAGES}`;
}
