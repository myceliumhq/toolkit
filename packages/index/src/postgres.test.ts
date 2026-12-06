import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { openPostgresSemanticIndex, type SourceAdapter } from "./index.js";
import { PostgresStore } from "./postgres.js";

const url = process.env.TEST_POSTGRES_URL;

test("PostgreSQL identity and vectors stay in the same snapshot during a rebuild", {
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
      model: "old",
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
    embedConcurrency: 1,
    maxItemsPerSync: 10,
    queryTimeoutMs: 3000,
  };
  const adapter = (id: string): SourceAdapter<string> => ({
    name: "fake",
    async *listChanged() {
      yield { id, contentHash: id, modifiedAt: "t" };
    },
    async fetchContent() {
      return id;
    },
  });
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const old = await openPostgresSemanticIndex(config);
    if (!old.available) throw new Error(old.reason);
    try {
      await old.index.sync(adapter("old"));
      const original = PostgresStore.prototype.knnSearch;
      const spy = vi.spyOn(PostgresStore.prototype, "knnSearch").mockImplementation(async function (
        this: PostgresStore,
        vector,
        limit,
      ) {
        entered();
        await gate;
        return original.call(this, vector, limit);
      });
      try {
        const search = old.index.searchStrict("query", 5);
        await started;
        const current = await openPostgresSemanticIndex({
          ...config,
          embeddingProvider: { ...config.embeddingProvider, model: "new" },
        });
        if (!current.available) throw new Error(current.reason);
        try {
          await current.index.sync(adapter("new"));
          release();
          expect(await search).toMatchObject([{ sourceId: "old" }]);
        } finally {
          release();
          await current.index.close();
        }
      } finally {
        release();
        spy.mockRestore();
      }
    } finally {
      await old.index.close();
    }
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("PostgreSQL overlapping legacy sync and reconcile wait for the holder", {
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
    maxItemsPerSync: 20,
    queryTimeoutMs: 3000,
  };
  let entered!: () => void;
  let release!: () => void;
  let callbackSearch: () => Promise<void> = async () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const adapter: SourceAdapter<string> = {
    name: "fake",
    async *listChanged() {
      yield { id: "one", contentHash: "hash", modifiedAt: "tied" };
    },
    async fetchContent() {
      await callbackSearch();
      entered();
      await blocked;
      return "hello";
    },
    async *listAllIds() {
      yield "one";
    },
  };
  try {
    const opened = await openPostgresSemanticIndex(config);
    if (!opened.available) throw new Error(opened.reason);
    callbackSearch = async () => {
      expect(await opened.index.searchStrict("hello", 5)).toEqual([]);
    };
    try {
      const first = opened.index.sync(adapter);
      await started;
      expect(await opened.index.searchStrict("hello", 5)).toEqual([]);
      const waiters = Array.from({ length: 12 }, () => opened.index.sync(adapter));
      const reconcile = opened.index.reconcile(adapter);
      const read = await Promise.race([
        opened.index.getSourceContentHash("one").then(() => "read"),
        new Promise<string>((resolve) => setTimeout(() => resolve("starved"), 1000)),
      ]);
      expect(read).toBe("read");
      release();
      expect((await first).processed).toBe(1);
      for (const result of await Promise.all(waiters)) expect(result.skippedUnchanged).toBe(1);
      expect((await reconcile).deleted).toBe(0);
      expect(await opened.index.sourceCount()).toBe(1);
      callbackSearch = async () => {};
      let embeddingReady!: () => void;
      let releaseEmbedding!: () => void;
      const embeddingStarted = new Promise<void>((resolve) => {
        embeddingReady = resolve;
      });
      const embeddingGate = new Promise<void>((resolve) => {
        releaseEmbedding = resolve;
      });
      const originalEmbedQuery = config.embeddingProvider.embedQuery;
      config.embeddingProvider.embedQuery = async () => {
        embeddingReady();
        await embeddingGate;
        return [1, 0];
      };
      const pendingSearch = opened.index.searchStrict("hello", 5);
      const pendingFailure = expect(pendingSearch).rejects.toThrow("stale index identity");
      await embeddingStarted;
      const current = await openPostgresSemanticIndex({
        ...config,
        embeddingProvider: {
          ...config.embeddingProvider,
          model: "new",
          embedQuery: originalEmbedQuery,
        },
      });
      if (!current.available) throw new Error(current.reason);
      config.embeddingProvider.embedQuery = originalEmbedQuery;
      releaseEmbedding();
      await pendingFailure;
      try {
        expect((await current.index.sync(adapter)).processed).toBe(1);
        await expect(opened.index.sync(adapter)).rejects.toThrow("stale index identity");
        await expect(opened.index.startAddOnlyRecovery()).rejects.toThrow("stale index identity");
        await expect(opened.index.searchStrict("hello", 5)).rejects.toThrow("stale index identity");
        const warnings: string[] = [];
        expect(
          await opened.index.search("hello", 5, { warn: (message) => warnings.push(message) }),
        ).toEqual([]);
        expect(warnings).toHaveLength(1);
        expect(await current.index.searchStrict("hello", 5)).toHaveLength(1);
        expect(await current.index.getSourceContentHash("one")).toBe("hash");
      } finally {
        await current.index.close();
      }
    } finally {
      release();
      await opened.index.close();
    }
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("PostgreSQL concurrent workers isolate failed upserts", { skip: !url }, async () => {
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
    maxItemsPerSync: 20,
    queryTimeoutMs: 3000,
  };
  const adapter = (hash: string): SourceAdapter<string> => ({
    name: "fake",
    async *listChanged() {
      for (const id of ["bad", "good"]) yield { id, contentHash: hash, modifiedAt: "tied" };
    },
    async fetchContent(id) {
      return `${hash} ${id}`;
    },
  });
  try {
    const opened = await openPostgresSemanticIndex(config);
    if (!opened.available) throw new Error(opened.reason);
    try {
      expect((await opened.index.sync(adapter("old"))).processed).toBe(2);
      await admin.query(
        `CREATE FUNCTION ${schema}.reject_bad() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.source_id = 'bad' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$`,
      );
      await admin.query(
        `CREATE TRIGGER reject_bad BEFORE INSERT ON ${schema}.semantic_chunks FOR EACH ROW EXECUTE FUNCTION ${schema}.reject_bad()`,
      );
      expect(await opened.index.sync(adapter("new"))).toMatchObject({ processed: 1, failed: 1 });
      expect(await opened.index.getSourceContentHash("bad")).toBe("old");
      expect(await opened.index.getSourceContentHash("good")).toBe("new");
      const { rows } = await admin.query(
        `SELECT source_id, text FROM ${schema}.semantic_chunks ORDER BY source_id`,
      );
      expect(rows).toEqual([
        { source_id: "bad", text: "old bad" },
        { source_id: "good", text: "new good" },
      ]);
    } finally {
      await opened.index.close();
    }
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("PostgreSQL add-only recovery resumes without deleting ambiguous IDs", {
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
    embedConcurrency: 1,
    maxItemsPerSync: 1,
    queryTimeoutMs: 3000,
  };
  const adapter = {
    async *listAll(cursor: string | undefined) {
      for (const id of [1, 2]) if (id > Number(cursor ?? 0)) yield { cursor: String(id), id };
    },
    async getCurrent(id: number) {
      if (id === 1) return undefined;
      return { content: "new", contentHash: "new", modifiedAt: "tied" };
    },
  };
  try {
    const first = await openPostgresSemanticIndex(config);
    if (!first.available) throw new Error(first.reason);
    await first.index.sync({
      name: "fake",
      async *listChanged() {
        yield { id: 1, contentHash: "old", modifiedAt: "tied" };
      },
      async fetchContent() {
        return "old";
      },
    });
    await first.index.startAddOnlyRecovery();
    await expect(first.index.startDurableRecovery()).rejects.toThrow("disabled");
    expect(await first.index.recoverAddOnly(adapter)).toEqual({ checked: 1, complete: false });
    expect(await first.index.durableStatus()).toEqual({
      pending: 1,
      recovery: { phase: "add-only", cursor: "1" },
    });
    await first.index.close();
    const second = await openPostgresSemanticIndex(config);
    if (!second.available) throw new Error(second.reason);
    try {
      expect(await second.index.recoverAddOnly(adapter)).toEqual({ checked: 1, complete: false });
      expect(await second.index.recoverAddOnly(adapter)).toEqual({ checked: 0, complete: true });
      expect(await second.index.durableStatus()).toEqual({ pending: 2, recovery: null });
      expect((await second.index.drainAddOnly(adapter)).failed).toBe(1);
      expect((await second.index.drainAddOnly(adapter)).processed).toBe(1);
      expect(await second.index.sourceCount()).toBe(2);
      expect(await second.index.durableStatus()).toEqual({ pending: 1, recovery: null });
      expect(
        (
          await second.index.drainAddOnly({
            async getCurrent(_id: number) {
              throw new Error("404 ambiguous");
            },
          })
        ).failed,
      ).toBe(1);
      expect(await second.index.durableStatus()).toEqual({ pending: 1, recovery: null });
      expect(await second.index.search("old", 5)).toEqual(
        expect.arrayContaining([expect.objectContaining({ sourceId: "1" })]),
      );
    } finally {
      await second.index.close();
    }
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test("PostgreSQL durable handle retries after restart and locks across handles", {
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
    embedConcurrency: 1,
    maxItemsPerSync: 1,
    queryTimeoutMs: 3000,
  };
  let failing = true;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const adapter = {
    async *listChanges(cursor: string | undefined) {
      if (!cursor) yield { cursor: "1", id: 1 };
    },
    async getCurrent(_id: number) {
      if (failing) {
        entered();
        await blocked;
        throw new Error("offline");
      }
      return { content: "hello", contentHash: "hash", modifiedAt: "tied" };
    },
    async *listAll(cursor: string | undefined) {
      if (!cursor) yield { cursor: "1", id: 1 };
    },
    async resolveIndexId(id: string) {
      return id === "1" ? 1 : undefined;
    },
  };
  try {
    const first = await openPostgresSemanticIndex(config);
    const other = await openPostgresSemanticIndex(config);
    if (!first.available || !other.available) throw new Error("open failed");
    const running = first.index.syncDurable(adapter);
    await started;
    expect(await other.index.getSourceContentHash("1")).toBeUndefined();
    const competing = other.index.syncDurable(adapter);
    const reopening = openPostgresSemanticIndex(config);
    release();
    expect((await running).failed).toBe(1);
    await competing;
    const third = await reopening;
    expect(third.available).toBe(true);
    if (third.available) await third.index.close();
    await first.index.close();
    await other.index.close();
    failing = false;
    const reopened = await openPostgresSemanticIndex(config);
    if (!reopened.available) throw new Error(reopened.reason);
    try {
      expect((await reopened.index.syncDurable(adapter)).processed).toBe(1);
      await reopened.index.startAddOnlyRecovery();
      let complete = false;
      for (let i = 0; i < 6 && !complete; i++)
        complete = (await reopened.index.recoverAddOnly(adapter)).complete;
      expect(complete).toBe(true);
      expect(await reopened.index.sourceCount()).toBe(1);
    } finally {
      await reopened.index.close();
    }
  } finally {
    release();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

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
    expect(await first.index.getSourceContentHash("one")).toBeUndefined();
    expect((await first.index.sync(adapter)).processed).toBe(2);
    expect(await first.index.getSourceContentHash("one")).toBe("one");
    expect(await first.index.getSourceContentHash("missing")).toBeUndefined();
    expect(await first.index.sourceCount()).toBe(2);
    expect(await first.index.search("content", 5)).toHaveLength(2);
    expect(await first.index.searchStrict("content", 5)).toHaveLength(2);
    config.embeddingProvider.embedQuery = async () => {
      throw new Error("embedding offline");
    };
    await expect(first.index.searchStrict("content", 5)).rejects.toThrow("embedding offline");
    const warnings: string[] = [];
    expect(
      await first.index.search("content", 5, { warn: (message) => warnings.push(message) }),
    ).toEqual([]);
    expect(warnings).toHaveLength(1);
    config.queryTimeoutMs = 10;
    config.embeddingProvider.embedQuery = () => new Promise<number[]>(() => {});
    await expect(first.index.searchStrict("content", 5)).rejects.toThrow("timed out");
    config.queryTimeoutMs = 3000;
    config.embeddingProvider.embedQuery = async () => [1, 0];
    await admin.query(`ALTER TABLE ${schema}.semantic_chunks RENAME TO hidden_chunks`);
    try {
      await expect(first.index.searchStrict("content", 5)).rejects.toThrow();
    } finally {
      await admin.query(`ALTER TABLE ${schema}.hidden_chunks RENAME TO semantic_chunks`);
    }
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
    expect(await first.index.getSourceContentHash("one")).toBe("one");
    expect(await first.index.sourceCount()).toBe(2);
    expect(await first.index.search("content", 5)).toHaveLength(2);
    config.embeddingProvider.embedBatch = async (texts) => texts.map(() => [1, 0]);
    ids.pop();
    expect((await first.index.reconcile(adapter)).deleted).toBe(1);
    expect(await first.index.getSourceContentHash("two")).toBeUndefined();
    await first.index.close();

    const second = await openPostgresSemanticIndex(config);
    if (!second.available) throw new Error(second.reason);
    expect(await second.index.sourceCount()).toBe(1);
    expect(await second.index.getSourceContentHash("one")).toBe("one");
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
