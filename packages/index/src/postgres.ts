import pg from "pg";
import type { SemanticIndexConfig, SourceAdapter } from "./index.js";
import { runReconcile } from "./reconcile.js";
import { searchSemantic } from "./search.js";
import type { IndexStore } from "./store.js";
import { runIncrementalSync, type SyncLogger } from "./sync.js";
import { type ChunkHit, type IndexIdentity, identitiesMatch, type UpsertChunk } from "./types.js";

const schema = `
CREATE TABLE IF NOT EXISTS semantic_index_meta (id integer PRIMARY KEY CHECK (id = 1), provider_id text NOT NULL, model text NOT NULL, dimensions integer NOT NULL, chunk_tokens integer NOT NULL, chunk_overlap integer NOT NULL);
CREATE TABLE IF NOT EXISTS semantic_sources (source_id text PRIMARY KEY, content_hash text NOT NULL, modified_at text NOT NULL, indexed_at text NOT NULL);
CREATE TABLE IF NOT EXISTS semantic_chunks (id text PRIMARY KEY, source_id text NOT NULL, start_line integer NOT NULL, end_line integer NOT NULL, text text NOT NULL, hash text NOT NULL, embedding double precision[] NOT NULL);
CREATE INDEX IF NOT EXISTS semantic_chunks_source_id ON semantic_chunks(source_id);
CREATE TABLE IF NOT EXISTS semantic_sync_state (id integer PRIMARY KEY CHECK (id = 1), watermark text, updated_at text NOT NULL);
`;

class PostgresStore implements IndexStore {
  constructor(
    private readonly pool: pg.Pool,
    private readonly dimensions: number,
  ) {}

  private validate(vector: number[]) {
    if (vector.length !== this.dimensions || vector.some((n) => !Number.isFinite(n))) {
      throw new Error("@myceliumhq/index: invalid embedding vector");
    }
  }

  async initialize(identity: IndexIdentity) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('mycelium-semantic-index'))");
      await client.query(schema);
      const { rows } = await client.query("SELECT * FROM semantic_index_meta WHERE id = 1");
      const row = rows[0];
      const stored = row && {
        providerId: row.provider_id,
        model: row.model,
        dimensions: row.dimensions,
        chunkTokens: row.chunk_tokens,
        chunkOverlap: row.chunk_overlap,
      };
      if (!stored || !identitiesMatch(stored, identity)) {
        await client.query(
          "DELETE FROM semantic_chunks; DELETE FROM semantic_sources; DELETE FROM semantic_sync_state",
        );
        await client.query(
          `INSERT INTO semantic_index_meta VALUES (1,$1,$2,$3,$4,$5)
          ON CONFLICT (id) DO UPDATE SET provider_id=EXCLUDED.provider_id, model=EXCLUDED.model, dimensions=EXCLUDED.dimensions, chunk_tokens=EXCLUDED.chunk_tokens, chunk_overlap=EXCLUDED.chunk_overlap`,
          [
            identity.providerId,
            identity.model,
            identity.dimensions,
            identity.chunkTokens,
            identity.chunkOverlap,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getSyncWatermark() {
    const { rows } = await this.pool.query(
      "SELECT watermark FROM semantic_sync_state WHERE id = 1",
    );
    return (rows[0]?.watermark ?? undefined) as string | undefined;
  }
  async setSyncWatermark(value: string | undefined) {
    await this.pool.query(
      "INSERT INTO semantic_sync_state VALUES (1,$1,$2) ON CONFLICT (id) DO UPDATE SET watermark=EXCLUDED.watermark, updated_at=EXCLUDED.updated_at",
      [value ?? null, new Date().toISOString()],
    );
  }
  async getSourceContentHash(sourceId: string) {
    const { rows } = await this.pool.query(
      "SELECT content_hash FROM semantic_sources WHERE source_id=$1",
      [sourceId],
    );
    return rows[0]?.content_hash as string | undefined;
  }
  async upsertSource(sourceId: string, hash: string, modifiedAt: string, chunks: UpsertChunk[]) {
    for (const chunk of chunks) this.validate(chunk.embedding);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM semantic_chunks WHERE source_id=$1", [sourceId]);
      for (const chunk of chunks) {
        await client.query("INSERT INTO semantic_chunks VALUES ($1,$2,$3,$4,$5,$6,$7)", [
          chunk.id,
          sourceId,
          chunk.startLine,
          chunk.endLine,
          chunk.text,
          chunk.hash,
          chunk.embedding,
        ]);
      }
      await client.query(
        "INSERT INTO semantic_sources VALUES ($1,$2,$3,$4) ON CONFLICT (source_id) DO UPDATE SET content_hash=EXCLUDED.content_hash, modified_at=EXCLUDED.modified_at, indexed_at=EXCLUDED.indexed_at",
        [sourceId, hash, modifiedAt, new Date().toISOString()],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async deleteSource(sourceId: string) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM semantic_chunks WHERE source_id=$1", [sourceId]);
      await client.query("DELETE FROM semantic_sources WHERE source_id=$1", [sourceId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async listSourceIds() {
    const { rows } = await this.pool.query("SELECT source_id FROM semantic_sources");
    return rows.map((row) => row.source_id as string);
  }
  async sourceCount() {
    const { rows } = await this.pool.query("SELECT count(*)::integer AS n FROM semantic_sources");
    return rows[0].n as number;
  }
  async knnSearch(vector: number[], limit: number): Promise<ChunkHit[]> {
    this.validate(vector);
    // shortcut: exact full scan is linear in chunk count, use pgvector when scale demands an index.
    const { rows } = await this.pool.query(
      `SELECT c.id, c.source_id, c.start_line, c.end_line, c.text,
      sum(a.x * a.y) / NULLIF(sqrt(sum(a.x*a.x) * sum(a.y*a.y)), 0) AS score
      FROM semantic_chunks c CROSS JOIN LATERAL unnest(c.embedding, $1::double precision[]) AS a(x,y)
      GROUP BY c.id ORDER BY score DESC NULLS LAST LIMIT $2`,
      [vector, limit],
    );
    return rows.map((row) => ({
      chunkId: row.id,
      sourceId: row.source_id,
      startLine: row.start_line,
      endLine: row.end_line,
      text: row.text,
      score: row.score ?? 0,
    }));
  }
  close() {
    return this.pool.end();
  }
}

export type PostgresSemanticIndexConfig = Omit<SemanticIndexConfig, "dbPath"> & {
  connectionString: string;
};

export async function openPostgresSemanticIndex(
  config: PostgresSemanticIndexConfig,
): Promise<
  { available: true; index: PostgresSemanticIndex } | { available: false; reason: string }
> {
  if (
    !Number.isInteger(config.embeddingProvider.dimensions) ||
    config.embeddingProvider.dimensions <= 0
  )
    return { available: false, reason: "@myceliumhq/index: invalid embedding dimensions" };
  const pool = new pg.Pool({ connectionString: config.connectionString });
  const store = new PostgresStore(pool, config.embeddingProvider.dimensions);
  try {
    await store.initialize({
      providerId: config.embeddingProvider.id,
      model: config.embeddingProvider.model,
      dimensions: config.embeddingProvider.dimensions,
      chunkTokens: config.chunkTokens,
      chunkOverlap: config.chunkOverlap,
    });
    return { available: true, index: new PostgresSemanticIndex(store, config) };
  } catch (error) {
    await pool.end();
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export class PostgresSemanticIndex {
  constructor(
    private readonly store: PostgresStore,
    private readonly config: PostgresSemanticIndexConfig,
  ) {}
  sync<TId extends string | number>(adapter: SourceAdapter<TId>, logger?: SyncLogger) {
    return runIncrementalSync({ adapter, store: this.store, ...this.config, logger });
  }
  reconcile<TId extends string | number>(adapter: SourceAdapter<TId>) {
    return runReconcile(adapter, this.store);
  }
  search(term: string | undefined, limit: number, logger?: { warn: (message: string) => void }) {
    return searchSemantic(
      {
        store: this.store,
        embeddingProvider: this.config.embeddingProvider,
        queryTimeoutMs: this.config.queryTimeoutMs,
        logger,
      },
      term,
      limit,
    );
  }
  sourceCount() {
    return this.store.sourceCount();
  }
  close() {
    return this.store.close();
  }
}
