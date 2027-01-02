export const MODELS = {
  chat: {
    flagship: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    reasoning: "@cf/zai-org/glm-5.3",
    fast: "@cf/google/gemma-4-26b-a4b-it",
    coding: "@cf/zai-org/glm-5.3",
    multimodal: "@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    general: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    lightweight: "@cf/meta/llama-3.1-8b-instruct-fast",
    vision: "@cf/qwen/qwen3.8-27b",
    mistralVision: "@cf/mistralai/mistral-small-3.1-24b-instruct",
  },
  vision: { primary: "@cf/qwen/qwen3.8-27b", fast: "@cf/google/gemma-4-26b-a4b-it", mistral: "@cf/mistralai/mistral-small-3.1-24b-instruct" },
  imageGen: { flagship: "@cf/black-forest-labs/flux-2-dev", fast: "@cf/black-forest-labs/flux-2-klein-4b", balanced: "@cf/black-forest-labs/flux-2-klein-9b", schnell: "@cf/black-forest-labs/flux-1-schnell", leonardo: "@cf/leonardo/lucid-origin", phoenix: "@cf/leonardo/phoenix-1.0" },
  stt: { batch: "@cf/deepgram/nova-3", realtime: "@cf/deepgram/flux" },
  tts: { en: "@cf/deepgram/aura-2-en", es: "@cf/deepgram/aura-2-es", multi: "@cf/deepgram/aura-2-en" },
  embeddings: { primary: "@cf/baai/bge-large-en-v1.5", japanese: "@cf/pfnet/plamo-embedding-1b" },
  translation: "@cf/meta/m2m100-1.2b",
  turnDetection: "@cf/pipecat-ai/smart-turn-v2",
} as const;

export const AGENT_MODELS = {
  nexus: { primary: MODELS.chat.reasoning, fallback: MODELS.chat.flagship, fast: MODELS.chat.fast },
  builder: { primary: MODELS.chat.coding, fallback: MODELS.chat.flagship, fast: MODELS.chat.multimodal },
  researcher: { primary: MODELS.chat.reasoning, fallback: MODELS.chat.flagship, fast: MODELS.chat.fast },
  creative: { primary: MODELS.chat.multimodal, fallback: MODELS.chat.vision, fast: MODELS.chat.fast },
  analyst: { primary: MODELS.chat.reasoning, fallback: MODELS.chat.multimodal, fast: MODELS.chat.fast },
} as const;

export const EMBED_DIMENSIONS = 1024;

// Workers AI answers in two shapes: older models return `{ response, tool_calls }`,
// newer ones (DeepSeek V4.1, GLM 5.3, Gemma 4, Qwen 3.8) return an OpenAI-style
// `{ choices: [{ message: { content, tool_calls } }] }`. Read either.
export function aiResponseText(result: unknown): string {
  const r = result as any;
  if (typeof r?.response === "string") return r.response;
  const content = r?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : "";
}
