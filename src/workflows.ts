import { WorkflowEntrypoint } from "cloudflare:workers";
import type { Env } from "./index";
import { MODELS } from "./models";

interface RAGParams {
  documentId: string;
  source: string;
  sourceKey: string;
  title?: string;
  /** Owner of the document; its vectors go into a namespace of that name. */
  userId: string;
}

type WorkflowEventLike<T> = { payload: T };
type WorkflowStepLike = {
  do<T>(name: string, callback: () => Promise<T>): Promise<T>;
};

/** Chunks embedded and stored in one workflow step. Workers AI takes at most 100 texts per call. */
const CHUNKS_PER_STEP = 50;

/**
 * Indexes an uploaded document. Steps pass only numbers to each other, because the engine allows 1 MiB per step result
 * and the text or the vectors of a larger document are more than that; each step reads the document again instead.
 */
export class RAGWorkflow extends WorkflowEntrypoint<Env, RAGParams> {
  async run(event: WorkflowEventLike<RAGParams>, step: WorkflowStepLike): Promise<void> {
    const { documentId, sourceKey, title, userId } = event.payload;
    const setStatus = (status: "indexed" | "failed", chunks: number) => this.env.DB.prepare("UPDATE documents SET status = ?, chunk_count = ? WHERE id = ?").bind(status, chunks, documentId).run();
    const readChunks = async () => {
      const obj = await this.env.BUCKET.get(sourceKey);
      return obj ? chunkText(await obj.text(), 1000, 200) : [];
    };
    try {
      const total = await step.do("count-chunks", async () => (await readChunks()).length);
      if (!total) throw new Error("The document is empty or its file is missing.");
      for (let from = 0; from < total; from += CHUNKS_PER_STEP) {
        await step.do(`index-chunks-${from}`, async () => {
          const chunks = (await readChunks()).slice(from, from + CHUNKS_PER_STEP);
          const r = await this.env.AI.run(MODELS.embeddings.primary, { text: chunks });
          const embeddings: number[][] = (r as any).data ?? [];
          if (embeddings.length !== chunks.length) throw new Error(`Got ${embeddings.length} embeddings for ${chunks.length} chunks.`);
          await this.env.VECTORIZE.insert(embeddings.map((values, i) => ({
            id: `${documentId}-${from + i}`,
            values,
            namespace: userId,
            metadata: { documentId, title: title ?? "", chunkIndex: from + i, text: chunks[i] },
          })));
          return chunks.length;
        });
      }
      await step.do("update-status", async () => { await setStatus("indexed", total); });
    } catch (error) {
      // The step retries are used up by now.
      console.error(`Indexing document ${documentId} failed:`, error);
      await step.do("mark-failed", async () => { await setStatus("failed", 0); });
    }
  }
}

function chunkText(text: string, chunkSize: number, overlap: number): string[] {
  if (chunkSize <= 0) throw new Error("chunkSize must be positive");
  const safeOverlap = Math.max(0, Math.min(overlap, chunkSize - 1));
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + chunkSize, text.length);
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start = end - safeOverlap;
  }
  return chunks;
}
