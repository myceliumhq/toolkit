import type { EmbeddingProvider } from "@myceliumhq/embed";
import type { IndexStore } from "./store.js";
import type { ChunkHit, SemanticMatch } from "./types.js";

export interface SearchDeps {
  store: IndexStore;
  embeddingProvider: EmbeddingProvider;
  queryTimeoutMs: number;
  logger?: { warn: (message: string) => void };
  knnSearch?: (
    vector: number[],
    limit: number,
    checkDeadline: () => void,
  ) => ChunkHit[] | Promise<ChunkHit[]>;
}

// Oversample chunk-level KNN hits before collapsing to one row per source, so
// a source doesn't get dropped just because its single best-matching chunk
// didn't make it into a `limit`-sized raw scan.
const CANDIDATE_OVERSAMPLE = 4;

// Embeds `searchTerm` (query-time — sources were embedded ahead of time, at
// sync time), does a chunk-level KNN scan, and collapses it to the single
// best-scoring chunk per source. Never throws — any embedding-provider or
// SQLite error, or a call that overruns `queryTimeoutMs`, resolves to `[]`
// so a caller's own lexical results still come back untouched (fail open).
export async function searchSemantic(
  deps: SearchDeps,
  searchTerm: string | undefined,
  limit: number,
): Promise<SemanticMatch[]> {
  if (!searchTerm) return [];

  try {
    return await searchSemanticStrict(deps, searchTerm, limit);
  } catch (err) {
    deps.logger?.warn(
      `@myceliumhq/index: query failed, falling back to lexical-only results: ${describeError(err)}`,
    );
    return [];
  }
}

/** Rejects on embedding, index, or timeout errors; an empty search term returns no matches. */
export function searchSemanticStrict(
  deps: SearchDeps,
  searchTerm: string | undefined,
  limit: number,
): Promise<SemanticMatch[]> {
  if (!searchTerm) return Promise.resolve([]);
  const start = performance.now();
  let expired = false;
  const checkDeadline = () => {
    if (expired || performance.now() - start >= deps.queryTimeoutMs)
      throw new Error(`semantic query timed out after ${deps.queryTimeoutMs}ms`);
  };
  return withTimeout(
    runQuery(deps, searchTerm, limit, checkDeadline),
    deps.queryTimeoutMs,
    start,
    () => {
      expired = true;
    },
  );
}

async function runQuery(
  deps: SearchDeps,
  searchTerm: string,
  limit: number,
  checkDeadline: () => void,
): Promise<SemanticMatch[]> {
  const queryEmbedding = await deps.embeddingProvider.embedQuery(searchTerm);
  checkDeadline();
  const count = Math.max(limit, 1) * CANDIDATE_OVERSAMPLE;
  const hits = await (deps.knnSearch
    ? deps.knnSearch(queryEmbedding, count, checkDeadline)
    : deps.store.knnSearch(queryEmbedding, count));

  const bestPerSource = new Map<
    string,
    { snippet: string; score: number; startLine: number; endLine: number }
  >();
  for (const hit of hits) {
    const existing = bestPerSource.get(hit.sourceId);
    if (!existing || hit.score > existing.score) {
      bestPerSource.set(hit.sourceId, {
        snippet: hit.text,
        score: hit.score,
        startLine: hit.startLine,
        endLine: hit.endLine,
      });
    }
  }

  return [...bestPerSource.entries()]
    .map(([sourceId, { snippet, score, startLine, endLine }]) => ({
      sourceId,
      snippet,
      score,
      startLine,
      endLine,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  start: number,
  expire: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = () => new Error(`semantic query timed out after ${ms}ms`);
    const timer = setTimeout(() => {
      expire();
      reject(timeout());
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        if (performance.now() - start >= ms) reject(timeout());
        else resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
