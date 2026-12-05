import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test } from "vitest";
import { openPostgresSemanticIndex, type SourceAdapter } from "./index.js";

const url = process.env.TEST_POSTGRES_URL;

test("PostgreSQL sync, search, persistence, reconcile and identity rebuild", {
  skip: !url,
}, async () => {
  const admin = new pg.Pool({ connectionString: url });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url as string);
  connection.searchParams.set("options", `-csearch_path=${schema},public`);
  const config = {
    connectionString: connection.toString(),
    embeddingProvider: {
      id: "fake",
      model: "one",
      dimensions: 2,
      async embedQuery() {
        return [1, 0];
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => [1, 0]);
      },
    },
    chunkTokens: 400,
    chunkOverlap: 80,
    embedConcurrency: 2,
    maxItemsPerSync: 200,
    queryTimeoutMs: 3000,
  };
  const ids = ["one", "two"];
  const adapter: SourceAdapter<string> = {
    name: "test",
    async *listChanged() {
      for (const id of ids) yield { id, contentHash: id, modifiedAt: "2026-01-01" };
    },
    async fetchContent(id) {
      return `content ${id}`;
    },
    async *listAllIds() {
      yield* ids;
    },
  };
  try {
    const first = await openPostgresSemanticIndex(config);
    if (!first.available) throw new Error(first.reason);
    expect((await first.index.sync(adapter)).processed).toBe(2);
    expect(await first.index.sourceCount()).toBe(2);
    expect(await first.index.search("content", 5)).toHaveLength(2);
    const explain = await admin.connect();
    try {
      await explain.query(`SET search_path TO ${schema}, public`);
      await explain.query("SET enable_seqscan = off");
      const plan = await explain.query(
        "EXPLAIN SELECT id FROM semantic_chunks WHERE (embedding <=> '[1,0]'::vector) < 'Infinity'::float8 ORDER BY embedding <=> '[1,0]'::vector LIMIT 5",
      );
      expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
        "semantic_chunks_embedding_hnsw",
      );
    } finally {
      explain.release();
    }
    expect((await first.index.sync(adapter)).skippedUnchanged).toBe(2);
    const invalidAdapter: SourceAdapter<string> = {
      ...adapter,
      async *listChanged() {
        yield { id: "one", contentHash: "changed", modifiedAt: "2026-01-02" };
      },
    };
    config.embeddingProvider.embedBatch = async (texts) => texts.map(() => [Number.NaN, 0]);
    expect((await first.index.sync(invalidAdapter)).failed).toBe(1);
    expect(await first.index.sourceCount()).toBe(2);
    expect(await first.index.search("content", 5)).toHaveLength(2);
    config.embeddingProvider.embedBatch = async (texts) => texts.map(() => [1, 0]);
    ids.pop();
    expect((await first.index.reconcile(adapter)).deleted).toBe(1);
    await first.index.close();

    const second = await openPostgresSemanticIndex(config);
    if (!second.available) throw new Error(second.reason);
    expect(await second.index.sourceCount()).toBe(1);
    await second.index.close();
    const rebuilt = await openPostgresSemanticIndex({
      ...config,
      embeddingProvider: { ...config.embeddingProvider, model: "two" },
    });
    if (!rebuilt.available) throw new Error(rebuilt.reason);
    expect(await rebuilt.index.sourceCount()).toBe(0);
    await rebuilt.index.close();
    const largeVector = Array.from({ length: 2001 }, (_, i) => (i === 0 ? 1 : 0));
    const large = await openPostgresSemanticIndex({
      ...config,
      embeddingProvider: {
        ...config.embeddingProvider,
        dimensions: largeVector.length,
        async embedQuery() {
          return largeVector;
        },
        async embedBatch(texts: string[]) {
          return texts.map(() => largeVector);
        },
      },
    });
    if (!large.available) throw new Error(large.reason);
    try {
      expect((await large.index.sync(adapter)).processed).toBe(1);
      await admin.query(
        `INSERT INTO ${schema}.semantic_chunks VALUES ('zero', 'zero', 1, 1, 'zero', 'hash', $1::vector)`,
        [JSON.stringify(Array(2001).fill(0))],
      );
      expect(await large.index.search("content", 1)).toHaveLength(1);
      expect(await large.index.search("content", 5)).toHaveLength(1);
      const indexes = await admin.query(
        "SELECT indexname FROM pg_indexes WHERE schemaname=$1 AND indexname='semantic_chunks_embedding_hnsw'",
        [schema],
      );
      expect(indexes.rows).toHaveLength(0);
    } finally {
      await large.index.close();
    }
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("migrates existing array embeddings and preserves sources and watermark", {
  skip: !url,
}, async () => {
  const admin = new pg.Pool({ connectionString: url });
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const client = await admin.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}, public`);
    await client.query(`
      CREATE TABLE semantic_index_meta (id integer PRIMARY KEY, provider_id text NOT NULL, model text NOT NULL, dimensions integer NOT NULL, chunk_tokens integer NOT NULL, chunk_overlap integer NOT NULL);
      INSERT INTO semantic_index_meta VALUES (1, 'fake', 'one', 2, 400, 80);
      CREATE TABLE semantic_sources (source_id text PRIMARY KEY, content_hash text NOT NULL, modified_at text NOT NULL, indexed_at text NOT NULL);
      INSERT INTO semantic_sources VALUES ('one', 'hash', '2026-01-01', '2026-01-01');
      CREATE TABLE semantic_chunks (id text PRIMARY KEY, source_id text NOT NULL, start_line integer NOT NULL, end_line integer NOT NULL, text text NOT NULL, hash text NOT NULL, embedding double precision[] NOT NULL);
      INSERT INTO semantic_chunks VALUES ('one:1-1', 'one', 1, 1, 'hello', 'hash', ARRAY[1.0]);
      CREATE TABLE semantic_sync_state (id integer PRIMARY KEY, watermark text, updated_at text NOT NULL);
      INSERT INTO semantic_sync_state VALUES (1, '2026-01-01', '2026-01-01');
    `);
    const connection = new URL(url as string);
    connection.searchParams.set("options", `-csearch_path=${schema},public`);
    const config = {
      connectionString: connection.toString(),
      embeddingProvider: {
        id: "fake",
        model: "one",
        dimensions: 2,
        async embedQuery() {
          return [1, 0];
        },
        async embedBatch() {
          return [];
        },
      },
      chunkTokens: 400,
      chunkOverlap: 80,
      embedConcurrency: 2,
      maxItemsPerSync: 200,
      queryTimeoutMs: 3000,
    };
    const noExtension = new URL(connection);
    noExtension.searchParams.set("options", `-csearch_path=${schema}`);
    expect(
      (await openPostgresSemanticIndex({ ...config, connectionString: noExtension.toString() }))
        .available,
    ).toBe(false);
    const failed = await openPostgresSemanticIndex(config);
    expect(failed.available).toBe(false);
    const unchanged = await client.query(
      "SELECT pg_typeof(embedding)::text AS type FROM semantic_chunks",
    );
    expect(unchanged.rows[0].type).toBe("double precision[]");
    await client.query("UPDATE semantic_chunks SET embedding = ARRAY[1.0,0.0]");
    const opened = await openPostgresSemanticIndex(config);
    if (!opened.available) throw new Error(opened.reason);
    try {
      expect(await opened.index.sourceCount()).toBe(1);
      expect(await opened.index.search("hello", 1)).toMatchObject([{ sourceId: "one", score: 1 }]);
      const state = await client.query("SELECT watermark FROM semantic_sync_state");
      expect(state.rows[0].watermark).toBe("2026-01-01");
      const column = await client.query(
        "SELECT pg_typeof(embedding)::text AS type FROM semantic_chunks",
      );
      expect(column.rows[0].type).toBe("vector");
    } finally {
      await opened.index.close();
    }
  } finally {
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    client.release();
    await admin.end();
  }
});

test("PostgreSQL open fails safely for invalid dimensions", async () => {
  const result = await openPostgresSemanticIndex({
    connectionString: "postgres://localhost/unused",
    embeddingProvider: {
      id: "x",
      model: "x",
      dimensions: 0,
      async embedQuery() {
        return [];
      },
      async embedBatch() {
        return [];
      },
    },
    chunkTokens: 400,
    chunkOverlap: 80,
    embedConcurrency: 2,
    maxItemsPerSync: 200,
    queryTimeoutMs: 3000,
  });
  expect(result.available).toBe(false);
});
