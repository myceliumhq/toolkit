import type { EmbeddingProvider } from "@myceliumhq/embed";
import { chunkText } from "./chunking.js";
import type { IndexStore } from "./store.js";
import type { SyncLogger } from "./sync.js";

/**
 * listChanges resumes exclusively after its opaque cursor. The feed must not
 * omit changes (including deletions) or insert later changes before a saved
 * cursor, even when timestamps tie. Every live item must appear on a first scan.
 * IDs must remain unique after String(id), matching the existing index format.
 */
export interface DurableSourceAdapter<TId extends string | number> {
  listChanges(cursor: string | undefined): AsyncIterable<{ cursor: string; id: TId }>;
  // Return metadata and content from the same version; undefined means deleted,
  // not a lookup error. Errors must throw so the item remains queued.
  getCurrent(
    id: TId,
  ): Promise<{ contentHash: string; modifiedAt: string; content: string } | undefined>;
}

/** Operations must be durable. Only one sync runner may use a store at a time. */
export interface DurableSyncState {
  getCursor(): Promise<string | undefined>;
  // Atomically persist both the cursor and the typed JSON id in the retry queue.
  checkpoint(cursor: string, id: string): Promise<void>;
  pending(limit: number): Promise<string[]>;
  remove(id: string): Promise<void>;
  // Move a failed id behind all other queued ids, durably.
  defer(id: string): Promise<void>;
}

export function encodeDurableId(id: string | number): string {
  if (typeof id !== "string" && (typeof id !== "number" || !Number.isSafeInteger(id))) {
    throw new Error("@myceliumhq/index: durable IDs must be strings or safe integers");
  }
  return JSON.stringify(id);
}

export async function runDurableSync<TId extends string | number>(params: {
  adapter: DurableSourceAdapter<TId>;
  state: DurableSyncState;
  store: IndexStore;
  embeddingProvider: EmbeddingProvider;
  chunkTokens: number;
  chunkOverlap: number;
  maxItemsPerSync: number;
  logger?: SyncLogger;
}): Promise<{
  enumerated: number;
  processed: number;
  failed: number;
  reachedEnd: boolean;
  feedError?: string;
}> {
  const { adapter, state, store, embeddingProvider, maxItemsPerSync, logger } = params;
  if (!Number.isSafeInteger(maxItemsPerSync) || maxItemsPerSync <= 0) {
    throw new Error("@myceliumhq/index: maxItemsPerSync must be a positive safe integer");
  }
  const result: {
    enumerated: number;
    processed: number;
    failed: number;
    reachedEnd: boolean;
    feedError?: string;
  } = { enumerated: 0, processed: 0, failed: 0, reachedEnd: false };
  const cursor = await state.getCursor();
  let iterator: AsyncIterator<{ cursor: string; id: TId }> | undefined;
  try {
    iterator = adapter.listChanges(cursor)[Symbol.asyncIterator]();
  } catch (error) {
    result.feedError = error instanceof Error ? error.message : String(error);
  }
  if (iterator)
    try {
      while (result.enumerated < maxItemsPerSync) {
        let next: IteratorResult<{ cursor: string; id: TId }>;
        try {
          next = await iterator.next();
        } catch (error) {
          result.feedError = error instanceof Error ? error.message : String(error);
          break;
        }
        if (next.done) {
          result.reachedEnd = true;
          break;
        }
        await state.checkpoint(next.value.cursor, encodeDurableId(next.value.id));
        result.enumerated++;
      }
    } finally {
      try {
        await iterator.return?.();
      } catch (error) {
        result.feedError ??= error instanceof Error ? error.message : String(error);
        result.reachedEnd = false;
      }
    }

  for (const encodedId of await state.pending(maxItemsPerSync)) {
    const id = JSON.parse(encodedId) as TId;
    const sourceId = String(id);
    try {
      const current = await adapter.getCurrent(id);
      if (!current) {
        await store.deleteSource(sourceId);
      } else if ((await store.getSourceContentHash(sourceId)) !== current.contentHash) {
        const chunks = chunkText(current.content, {
          tokens: params.chunkTokens,
          overlap: params.chunkOverlap,
        });
        const embeddings = chunks.length
          ? await embeddingProvider.embedBatch(chunks.map((c) => c.text))
          : [];
        if (embeddings.length !== chunks.length) throw new Error("embedding count mismatch");
        await store.upsertSource(
          sourceId,
          current.contentHash,
          current.modifiedAt,
          chunks.map((chunk, i) => ({
            id: `${sourceId}:${chunk.startLine}-${chunk.endLine}`,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            text: chunk.text,
            hash: chunk.hash,
            embedding: embeddings[i] ?? [],
          })),
        );
      }
      await state.remove(encodedId);
      result.processed++;
    } catch (error) {
      await state.defer(encodedId);
      result.failed++;
      logger?.warn(
        `@myceliumhq/index: failed to index ${sourceId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return result;
}
