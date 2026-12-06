import pg from "pg";
import { LocalSyncLock, withPostgresSyncLock } from "./durable-lock.js";
import {
  type AddOnlyRecoveryAdapter,
  type RecoveryAdapter,
  runAddOnlyRecovery,
  runRecovery,
} from "./durable-recovery.js";
import { type DurableSourceAdapter, runDurableSync } from "./durable-sync.js";
import type { SemanticIndexConfig, SourceAdapter } from "./index.js";
import { runReconcile } from "./reconcile.js";
import { searchSemantic, searchSemanticStrict } from "./search.js";
import type { IndexStore } from "./store.js";
import { runIncrementalSync, type SyncLogger } from "./sync.js";
import {
  type ChunkHit,
  type IndexIdentity,
  identitiesMatch,
  identityFromConfig,
  type SemanticMatch,
  type UpsertChunk,
} from "./types.js";

const schema = `
CREATE TABLE IF NOT EXISTS semantic_index_meta (id integer PRIMARY KEY CHECK (id = 1), provider_id text NOT NULL, model text NOT NULL, dimensions integer NOT NULL, chunk_tokens integer NOT NULL, chunk_overlap integer NOT NULL);
CREATE TABLE IF NOT EXISTS semantic_sources (source_id text PRIMARY KEY, content_hash text NOT NULL, modified_at text NOT NULL, indexed_at text NOT NULL);
CREATE TABLE IF NOT EXISTS semantic_chunks (id text PRIMARY KEY, source_id text NOT NULL, start_line integer NOT NULL, end_line integer NOT NULL, text text NOT NULL, hash text NOT NULL, embedding vector NOT NULL);
CREATE INDEX IF NOT EXISTS semantic_chunks_source_id ON semantic_chunks(source_id);
CREATE TABLE IF NOT EXISTS semantic_sync_state (id integer PRIMARY KEY CHECK (id = 1), watermark text, updated_at text NOT NULL);
CREATE TABLE IF NOT EXISTS semantic_durable_cursor (id integer PRIMARY KEY CHECK (id = 1), cursor text NOT NULL);
CREATE TABLE IF NOT EXISTS semantic_durable_queue (seq bigserial PRIMARY KEY, item_id text NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS semantic_recovery (id integer PRIMARY KEY CHECK (id = 1), phase text NOT NULL, cursor text);
`;

const MAX_QUEUED_SEARCH_CONNECTIONS = 4;

export class PostgresStore implements IndexStore {
  private readonly localLock = new LocalSyncLock();
  private queuedSearchConnections = 0;
  constructor(
    private readonly pool: pg.Pool,
    private readonly dimensions: number,
  ) {}

  withSyncLock<T>(fn: (store: PostgresStore) => Promise<T>): Promise<T> {
    return this.localLock.run(() =>
      withPostgresSyncLock(this.pool, (client) => {
        const query = client.query.bind(client);
        let tail = Promise.resolve();
        const acquire = async () => {
          const previous = tail;
          let release!: () => void;
          tail = new Promise<void>((resolve) => {
            release = resolve;
          });
          await previous;
          return release;
        };
        const lockedPool = {
          async query(text: string, values?: unknown[]) {
            const release = await acquire();
            try {
              return await query(text, values);
            } finally {
              release();
            }
          },
          async connect() {
            const release = await acquire();
            return { query, release };
          },
        } as unknown as pg.Pool;
        return fn(new PostgresStore(lockedPool, this.dimensions));
      }),
    );
  }

  async getIdentity(): Promise<IndexIdentity | undefined> {
    const { rows } = await this.pool.query(
      "SELECT provider_id, model, dimensions, chunk_tokens, chunk_overlap FROM semantic_index_meta WHERE id=1",
    );
    const row = rows[0];
    return (
      row && {
        providerId: row.provider_id,
        model: row.model,
        dimensions: row.dimensions,
        chunkTokens: row.chunk_tokens,
        chunkOverlap: row.chunk_overlap,
      }
    );
  }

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
          "DELETE FROM semantic_chunks; DELETE FROM semantic_sources; DELETE FROM semantic_sync_state; DELETE FROM semantic_durable_cursor; DELETE FROM semantic_durable_queue; DELETE FROM semantic_recovery",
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
      const { rows: columns } = await client.query(`SELECT t.typname, a.atttypmod
        FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
        WHERE a.attrelid = 'semantic_chunks'::regclass AND a.attname = 'embedding' AND NOT a.attisdropped`);
      const needsConversion =
        columns[0]?.typname !== "vector" || columns[0]?.atttypmod !== identity.dimensions;
      if (needsConversion || identity.dimensions > 2000) {
        const { rows: indexes } =
          await client.query(`SELECT format('%I.%I', n.nspname, i.relname) AS name
          FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_namespace n ON n.oid = i.relnamespace
          WHERE x.indrelid = 'semantic_chunks'::regclass AND i.relname = 'semantic_chunks_embedding_hnsw'`);
        if (indexes[0]) await client.query(`DROP INDEX ${indexes[0].name}`);
      }
      if (needsConversion) {
        await client.query(
          `ALTER TABLE semantic_chunks ALTER COLUMN embedding TYPE vector(${identity.dimensions}) USING embedding::vector(${identity.dimensions})`,
        );
      }
      if (identity.dimensions <= 2000) {
        await client.query(
          "CREATE INDEX IF NOT EXISTS semantic_chunks_embedding_hnsw ON semantic_chunks USING hnsw (embedding vector_cosine_ops)",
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
  async getCursor(): Promise<string | undefined> {
    const { rows } = await this.pool.query(
      "SELECT cursor FROM semantic_durable_cursor WHERE id = 1",
    );
    return rows[0]?.cursor;
  }
  async checkpoint(cursor: string, id: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO semantic_durable_queue (item_id) VALUES ($1) ON CONFLICT (item_id) DO NOTHING",
        [id],
      );
      await client.query(
        "INSERT INTO semantic_durable_cursor VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET cursor = EXCLUDED.cursor",
        [cursor],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async pending(limit: number): Promise<string[]> {
    const { rows } = await this.pool.query(
      "SELECT item_id FROM semantic_durable_queue ORDER BY seq LIMIT $1",
      [limit],
    );
    return rows.map((row) => row.item_id as string);
  }
  async remove(id: string): Promise<void> {
    await this.pool.query("DELETE FROM semantic_durable_queue WHERE item_id = $1", [id]);
  }
  async defer(id: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM semantic_durable_queue WHERE item_id = $1", [id]);
      await client.query("INSERT INTO semantic_durable_queue (item_id) VALUES ($1)", [id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async startRecovery(phase: "source" | "add-only" = "source"): Promise<void> {
    const active = await this.getRecovery();
    if (active && (active.phase === "add-only") !== (phase === "add-only")) {
      throw new Error("another recovery mode is active");
    }
    await this.pool.query(
      "INSERT INTO semantic_recovery VALUES (1, $1, NULL) ON CONFLICT (id) DO NOTHING",
      [phase],
    );
  }
  async getRecovery(): Promise<
    { phase: "source" | "index" | "add-only"; cursor: string | undefined } | undefined
  > {
    const { rows } = await this.pool.query(
      "SELECT phase, cursor FROM semantic_recovery WHERE id = 1",
    );
    return rows[0] && { phase: rows[0].phase, cursor: rows[0].cursor ?? undefined };
  }
  async recoveryEnqueue(
    phase: "source" | "index" | "add-only",
    cursor: string,
    id: string,
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO semantic_durable_queue (item_id) VALUES ($1) ON CONFLICT (item_id) DO NOTHING",
        [id],
      );
      await client.query("UPDATE semantic_recovery SET phase = $1, cursor = $2 WHERE id = 1", [
        phase,
        cursor,
      ]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async durableStatus() {
    const { rows } = await this.pool.query(
      "SELECT (SELECT COUNT(*) FROM semantic_durable_queue)::text AS pending, (SELECT phase FROM semantic_recovery WHERE id = 1) AS phase, (SELECT cursor FROM semantic_recovery WHERE id = 1) AS cursor",
    );
    const row = rows[0];
    const pending = Number(row.pending);
    if (!Number.isSafeInteger(pending))
      throw new Error("durable queue is too large to report accurately");
    return {
      pending,
      recovery:
        row.phase === null
          ? null
          : {
              phase: row.phase as "source" | "index" | "add-only",
              cursor: row.cursor as string | null,
            },
    };
  }
  async recoveryAdvance(
    phase: "source" | "index" | "done",
    cursor: string | undefined,
  ): Promise<void> {
    if (phase === "done") await this.pool.query("DELETE FROM semantic_recovery WHERE id = 1");
    else
      await this.pool.query("UPDATE semantic_recovery SET phase = $1, cursor = $2 WHERE id = 1", [
        phase,
        cursor ?? null,
      ]);
  }
  async indexIdsAfter(cursor: string | undefined, limit: number): Promise<string[]> {
    const { rows } = await this.pool.query(
      'SELECT source_id FROM semantic_sources WHERE ($1::text IS NULL OR source_id COLLATE "C" > $1 COLLATE "C") ORDER BY source_id COLLATE "C" LIMIT $2',
      [cursor ?? null, limit],
    );
    return rows.map((row) => row.source_id as string);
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
          JSON.stringify(chunk.embedding),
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
    if (vector.every((value) => value === 0)) return [];
    const { rows } = await this.pool.query(
      `SELECT c.id, c.source_id, c.start_line, c.end_line, c.text,
      1 - (c.embedding <=> $1::vector) AS score
      FROM semantic_chunks c WHERE (c.embedding <=> $1::vector) < 'Infinity'::float8
      ORDER BY c.embedding <=> $1::vector LIMIT $2`,
      [JSON.stringify(vector), limit],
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
  async searchSnapshot(
    vector: number[],
    limit: number,
    identity: IndexIdentity,
    checkDeadline: () => void,
  ): Promise<ChunkHit[]> {
    checkDeadline();
    // pg-pool reserves new clients synchronously but hands out idle clients on
    // the next tick, so account for already queued requests as well as idle.
    const available =
      this.pool.idleCount +
      (this.pool.options.max ?? 10) -
      this.pool.totalCount -
      this.pool.waitingCount;
    const queued = available <= 0;
    if (queued && this.queuedSearchConnections >= MAX_QUEUED_SEARCH_CONNECTIONS) {
      throw new Error("@myceliumhq/index: search connection capacity exhausted");
    }
    if (queued) this.queuedSearchConnections++;
    let client: pg.PoolClient;
    try {
      client = await this.pool.connect();
    } finally {
      if (queued) this.queuedSearchConnections--;
    }
    let begun = false;
    try {
      checkDeadline();
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      begun = true;
      checkDeadline();
      const store = new PostgresStore(
        { query: client.query.bind(client) } as unknown as pg.Pool,
        this.dimensions,
      );
      const current = await store.getIdentity();
      if (!current || !identitiesMatch(current, identity))
        throw new Error("@myceliumhq/index: stale index identity; reopen the index");
      checkDeadline();
      const hits = await store.knnSearch(vector, limit);
      await client.query("COMMIT");
      begun = false;
      return hits;
    } catch (error) {
      if (begun) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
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
    config.embeddingProvider.dimensions <= 0 ||
    config.embeddingProvider.dimensions > 16000
  )
    return { available: false, reason: "@myceliumhq/index: invalid embedding dimensions" };
  const pool = new pg.Pool({ connectionString: config.connectionString });
  const store = new PostgresStore(pool, config.embeddingProvider.dimensions);
  try {
    await store.withSyncLock((locked) =>
      locked.initialize({
        providerId: config.embeddingProvider.id,
        model: config.embeddingProvider.model,
        dimensions: config.embeddingProvider.dimensions,
        chunkTokens: config.chunkTokens,
        chunkOverlap: config.chunkOverlap,
      }),
    );
    return { available: true, index: new PostgresSemanticIndex(store, config) };
  } catch (error) {
    await pool.end();
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export class PostgresSemanticIndex {
  private readonly identity;
  constructor(
    private readonly store: PostgresStore,
    private readonly config: PostgresSemanticIndexConfig,
  ) {
    this.identity = identityFromConfig(config);
  }
  private withIdentity<T>(fn: (store: PostgresStore) => Promise<T>): Promise<T> {
    return this.store.withSyncLock(async (store) => {
      const current = await store.getIdentity();
      if (
        !current ||
        !identitiesMatch(current, this.identity) ||
        !identitiesMatch(identityFromConfig(this.config), this.identity)
      )
        throw new Error("@myceliumhq/index: stale index identity; reopen the index");
      return fn(store);
    });
  }
  private searchSnapshot(vector: number[], limit: number, checkDeadline: () => void) {
    if (!identitiesMatch(identityFromConfig(this.config), this.identity))
      throw new Error("@myceliumhq/index: stale index identity; reopen the index");
    return this.store.searchSnapshot(vector, limit, this.identity, checkDeadline);
  }
  sync<TId extends string | number>(adapter: SourceAdapter<TId>, logger?: SyncLogger) {
    return this.withIdentity((store) =>
      runIncrementalSync({ adapter, store, ...this.config, logger }),
    );
  }
  syncDurable<TId extends string | number>(
    adapter: DurableSourceAdapter<TId>,
    logger?: SyncLogger,
  ) {
    return this.withIdentity((store) =>
      runDurableSync({ adapter, state: store, store, ...this.config, logger }),
    );
  }
  drainDurable<TId extends string | number>(
    adapter: Pick<DurableSourceAdapter<TId>, "getCurrent">,
    logger?: SyncLogger,
  ) {
    return this.syncDurable(
      { getCurrent: (id: TId) => adapter.getCurrent(id), async *listChanges() {} },
      logger,
    );
  }
  startDurableRecovery() {
    return Promise.reject(new Error("destructive durable recovery is disabled"));
  }
  startAddOnlyRecovery() {
    return this.withIdentity((store) => store.startRecovery("add-only"));
  }
  recoverAddOnly<TId extends string | number>(adapter: AddOnlyRecoveryAdapter<TId>) {
    return this.withIdentity((store) =>
      runAddOnlyRecovery(adapter, store, this.config.maxItemsPerSync),
    );
  }
  drainAddOnly<TId extends string | number>(
    adapter: Pick<DurableSourceAdapter<TId>, "getCurrent">,
    logger?: SyncLogger,
  ) {
    return this.drainDurable(
      {
        async getCurrent(id: TId) {
          const current = await adapter.getCurrent(id);
          if (!current) throw new Error("add-only lookup did not return an item");
          return current;
        },
      },
      logger,
    );
  }
  durableStatus() {
    return this.store.durableStatus();
  }
  recoverDurable<TId extends string | number>(adapter: RecoveryAdapter<TId>) {
    return this.withIdentity((store) => runRecovery(adapter, store, this.config.maxItemsPerSync));
  }
  reconcile<TId extends string | number>(adapter: SourceAdapter<TId>) {
    return this.withIdentity((store) => runReconcile(adapter, store));
  }
  search(term: string | undefined, limit: number, logger?: { warn: (message: string) => void }) {
    return searchSemantic(
      {
        store: this.store,
        knnSearch: (vector, count, checkDeadline) =>
          this.searchSnapshot(vector, count, checkDeadline),
        embeddingProvider: this.config.embeddingProvider,
        queryTimeoutMs: this.config.queryTimeoutMs,
        logger,
      },
      term,
      limit,
    );
  }
  searchStrict(term: string | undefined, limit: number): Promise<SemanticMatch[]> {
    return searchSemanticStrict(
      {
        store: this.store,
        knnSearch: (vector, count, checkDeadline) =>
          this.searchSnapshot(vector, count, checkDeadline),
        embeddingProvider: this.config.embeddingProvider,
        queryTimeoutMs: this.config.queryTimeoutMs,
      },
      term,
      limit,
    );
  }
  sourceCount() {
    return this.store.sourceCount();
  }
  /** Last committed indexed hash, or undefined if absent; not an authorization or atomic freshness check. */
  getSourceContentHash(sourceId: string): Promise<string | undefined> {
    return this.store.getSourceContentHash(sourceId);
  }
  close() {
    return this.store.close();
  }
}
