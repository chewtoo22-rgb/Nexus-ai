import { Agent, type Connection, type ConnectionContext } from "agents";
import { withVoice, WorkersAIFluxSTT, WorkersAITTS, type VoiceTurnContext } from "@cloudflare/voice";
import { streamText } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { bindSession, sessionStillValid } from "./auth";
import { MODELS } from "./models";
import { checkRateLimit } from "./rate-limit";

type VoiceEnv = { AI: Ai };
const VoiceAgent = withVoice(Agent);

/** One object per user (index.ts), so the spoken conversation it keeps is that user's alone. */
export class NexusVoiceAgent extends VoiceAgent {
  transcriber = new WorkersAIFluxSTT((this.env as VoiceEnv).AI);
  tts = new WorkersAITTS((this.env as VoiceEnv).AI);

  onConnect(connection: Connection, context: ConnectionContext) {
    if (!bindSession(connection, context.request)) connection.close(1008, "Authentication required");
  }

  /** The session is checked again at the start of a call and at every turn, since a call can outlast it. */
  async beforeCallStart(connection: Connection): Promise<boolean> {
    return this.signedIn(connection);
  }

  private async signedIn(connection: Connection): Promise<boolean> {
    if (await sessionStillValid(this.env, connection)) return true;
    connection.close(1008, "Signed out");
    return false;
  }

  async onTurn(transcript: string, context: VoiceTurnContext) {
    if (!(await this.signedIn(context.connection))) return "";
    if (transcript.length > 8000) return "That was too long for me. Please say it in a shorter way.";
    const { userId } = context.connection.state as { userId: string };
    if (!(await checkRateLimit(this.env, `user:${userId}`, "voice")).allowed) return "You have reached this hour's voice limit. Please try again later.";
    const workersai = createWorkersAI({ binding: (this.env as VoiceEnv).AI });
    const result = streamText({
      model: workersai(MODELS.chat.flagship),
      system: "You are Nexus, a helpful voice assistant. Keep responses concise and conversational.",
      messages: [
        ...context.messages.map((m) => ({
          role: m.role as "user" | "assistant",
          content: m.content,
        })),
        { role: "user" as const, content: transcript },
      ],
      abortSignal: context.signal,
    });
    return result.textStream;
  }
}
