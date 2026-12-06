import { randomUUID } from "node:crypto";
import pg from "pg";
import { expect, test, vi } from "vitest";
import { withPostgresSyncLock } from "./durable-lock.js";
import { PostgresStore } from "./postgres.js";
import { searchSemanticStrict } from "./search.js";
import type { IndexStore } from "./store.js";

const url = process.env.TEST_POSTGRES_URL;

test("PostgreSQL pool waiter never runs a vector query after search timeout", {
  skip: !url,
}, async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const store = new PostgresStore(pool, 1);
  const spy = vi.spyOn(PostgresStore.prototype, "knnSearch");
  const holder = await pool.connect();
  try {
    const identity = {
      providerId: "fake",
      model: "fake",
      dimensions: 1,
      chunkTokens: 10,
      chunkOverlap: 0,
    };
    const search = searchSemanticStrict(
      {
        store: store as unknown as IndexStore,
        embeddingProvider: {
          id: "fake",
          model: "fake",
          dimensions: 1,
          async embedQuery() {
            return [1];
          },
          async embedBatch() {
            return [];
          },
        },
        queryTimeoutMs: 20,
        knnSearch: (vector, limit, check) => store.searchSnapshot(vector, limit, identity, check),
      },
      "query",
      1,
    );
    await expect(search).rejects.toThrow("timed out");
    holder.release();
    await pool.query("SELECT 1");
    expect(spy).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    await pool.end();
  }
});

test("PostgreSQL checkpoint rolls back and survives reconnect", { skip: !url }, async () => {
  const admin = new pg.Pool({ connectionString: url });
  const schema = `durable_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  const connection = new URL(url as string);
  connection.searchParams.set("options", `-csearch_path=${schema}`);
  let pool = new pg.Pool({ connectionString: connection.toString() });
  try {
    await pool.query(`
      CREATE TABLE semantic_durable_cursor (id integer PRIMARY KEY CHECK (id = 1), cursor text NOT NULL);
      CREATE TABLE semantic_durable_queue (seq bigserial PRIMARY KEY, item_id text NOT NULL UNIQUE);
      CREATE TABLE semantic_recovery (id integer PRIMARY KEY CHECK (id = 1), phase text NOT NULL, cursor text);
      CREATE TABLE semantic_sources (source_id text PRIMARY KEY);
      CREATE FUNCTION reject_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER reject_update BEFORE UPDATE ON semantic_durable_cursor FOR EACH ROW EXECUTE FUNCTION reject_update();
    `);
    const first = new PostgresStore(pool, 1);
    await first.checkpoint("first", JSON.stringify(1));
    await expect(first.checkpoint("second", JSON.stringify(2))).rejects.toThrow("injected");
    await pool.end();
    pool = new pg.Pool({ connectionString: connection.toString() });
    const second = new PostgresStore(pool, 1);
    expect(await second.getCursor()).toBe("first");
    expect(await second.pending(10)).toEqual(["1"]);
    await pool.query("DROP TRIGGER reject_update ON semantic_durable_cursor");
    await second.checkpoint("second", JSON.stringify("1"));
    await second.defer("1");
    expect(await second.pending(10)).toEqual(['"1"', "1"]);
    await second.startRecovery();
    await second.recoveryEnqueue("source", "page-1", '"recovered"');
    expect(await second.getRecovery()).toEqual({ phase: "source", cursor: "page-1" });
    await pool.query("INSERT INTO semantic_sources VALUES ('a'), ('b')");
    expect(await second.indexIdsAfter("a", 1)).toEqual(["b"]);
    await second.recoveryAdvance("done", undefined);
    await second.startRecovery("add-only");
    await pool.query(
      "CREATE TRIGGER reject_recovery BEFORE UPDATE ON semantic_recovery FOR EACH ROW EXECUTE FUNCTION reject_update()",
    );
    await expect(second.recoveryEnqueue("add-only", "1", "new-id")).rejects.toThrow("injected");
    await pool.end();
    pool = new pg.Pool({ connectionString: connection.toString() });
    const restarted = new PostgresStore(pool, 1);
    expect(await restarted.durableStatus()).toEqual({
      pending: 3,
      recovery: { phase: "add-only", cursor: null },
    });
    expect(await restarted.pending(10)).not.toContain("new-id");
    await pool.query("DROP TRIGGER reject_recovery ON semantic_recovery");
    await restarted.recoveryEnqueue("add-only", "1", "new-id");
    expect(await restarted.durableStatus()).toEqual({
      pending: 4,
      recovery: { phase: "add-only", cursor: "1" },
    });
    const victim = await pool.connect();
    try {
      await victim.query("BEGIN");
      await victim.query("INSERT INTO semantic_durable_queue(item_id) VALUES ('crash-id')");
      await victim.query("UPDATE semantic_recovery SET cursor='crash' WHERE id=1");
      await expect(victim.query("SELECT pg_terminate_backend(pg_backend_pid())")).rejects.toThrow();
    } finally {
      victim.release(true);
    }
    expect(await restarted.durableStatus()).toEqual({
      pending: 4,
      recovery: { phase: "add-only", cursor: "1" },
    });
    await withPostgresSyncLock(pool, async () => {
      await expect(withPostgresSyncLock(pool, async () => {}, 20)).rejects.toThrow(
        "timed out waiting",
      );
    });
    await withPostgresSyncLock(pool, async () => {});
    let holderPid = 0;
    let ready!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = withPostgresSyncLock(pool, async (client) => {
      const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
      holderPid = rows[0].pid;
      ready();
      await blocked;
      await client.query("SELECT 1");
    }).catch((error: unknown) => error);
    await started;
    const waiting = withPostgresSyncLock(pool, async () => "acquired");
    await admin.query("SELECT pg_terminate_backend($1)", [holderPid]);
    release();
    expect(await held).toBeInstanceOf(Error);
    expect(await waiting).toBe("acquired");
    await expect(
      withPostgresSyncLock(pool, async (client) => {
        const { rows } = await client.query("SELECT pg_backend_pid() AS pid");
        await admin.query("SELECT pg_terminate_backend($1)", [rows[0].pid]);
        await expect(client.query("SELECT 1")).rejects.toThrow();
      }),
    ).rejects.toThrow();
    await withPostgresSyncLock(pool, async () => {});
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
