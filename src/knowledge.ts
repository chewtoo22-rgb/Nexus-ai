import { MODELS } from "./models";

/** Nearest passages from this user's own documents, best first. Used by /api/search and the search_knowledge tool. */
export async function searchOwnDocuments(env: any, userId: string, query: string): Promise<any[]> {
  const emb = await env.AI.run(MODELS.embeddings.primary, { text: [query] });
  // The RAG workflow stores each user's vectors in a namespace of their own, so other users' documents cannot fill the results.
  const r = await env.VECTORIZE.query(emb?.data?.[0] ?? [], { topK: 20, namespace: userId, returnMetadata: "all" });
  const matches: any[] = r.matches ?? [];
  const docId = (m: any) => String(m.metadata?.documentId ?? "");
  const ids = [...new Set(matches.map(docId).filter(Boolean))];
  if (!ids.length) return [];
  // D1 has the last word on who owns a document, and knows which ones are gone.
  const owned = await env.DB.prepare(`SELECT id FROM documents WHERE user_id = ? AND id IN (${ids.map(() => "?").join(", ")})`).bind(userId, ...ids).all();
  const ownedIds = new Set((owned.results ?? []).map((row: any) => String(row.id)));
  return matches.filter((m) => ownedIds.has(docId(m)));
}

/**
 * Stores a document and queues it for indexing. When a step fails nothing is left behind, so the list never shows
 * a document as pending that nobody is going to process.
 */
export async function storeDocument(env: any, userId: string, doc: { title: string; fileName: string; source: "r2" | "upload"; body: string | ReadableStream }): Promise<string> {
  const id = crypto.randomUUID();
  const key = `documents/${id}/${doc.fileName}`;
  try {
    await env.BUCKET.put(key, doc.body);
    await env.DB.prepare("INSERT INTO documents (id, source, source_key, title, status, user_id) VALUES (?, ?, ?, ?, 'pending', ?)").bind(id, doc.source, key, doc.title, userId).run();
    await env.DOC_QUEUE.send({ documentId: id, source: "r2", sourceKey: key, title: doc.title, userId });
  } catch (error) {
    await Promise.allSettled([env.DB.prepare("DELETE FROM documents WHERE id = ?").bind(id).run(), env.BUCKET.delete(key)]);
    throw error;
  }
  return id;
}
