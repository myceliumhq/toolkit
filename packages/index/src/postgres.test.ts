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
  connection.searchParams.set("options", `-csearch_path=${schema}`);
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
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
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
