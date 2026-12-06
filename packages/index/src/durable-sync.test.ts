import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { withSqliteSyncLock } from "./durable-lock.js";
import { runRecovery } from "./durable-recovery.js";
import { type DurableSyncState, runDurableSync } from "./durable-sync.js";
import { type IndexStore, SemanticIndexStore } from "./store.js";

test("bounded cursor progress survives restart, timestamp ties, failures and deletion", async () => {
  let cursor: string | undefined;
  let queue: string[] = [];
  const state: DurableSyncState = {
    async getCursor() {
      return cursor;
    },
    async checkpoint(next, id) {
      cursor = next;
      if (!queue.includes(id)) queue.push(id);
    },
    async pending(limit) {
      return queue.slice(0, limit);
    },
    async remove(id) {
      queue = queue.filter((value) => value !== id);
    },
    async defer(id) {
      queue = [...queue.filter((value) => value !== id), id];
    },
  };
  const indexed = new Map<string, string>();
  const store = {
    getSourceContentHash: (id: string) => indexed.get(id),
    upsertSource: (id: string, hash: string) => {
      indexed.set(id, hash);
    },
    deleteSource: (id: string) => {
      indexed.delete(id);
    },
  } as unknown as IndexStore;
  const items = new Map([
    [1, "one"],
    [2, "two"],
    [3, "three"],
  ]);
  let fail = true;
  const adapter = {
    async *listChanges(after: string | undefined) {
      for (let i = Number(after ?? 0) + 1; i <= 3; i++) yield { cursor: String(i), id: i };
    },
    async getCurrent(id: number) {
      if (id === 1 && fail) throw new Error("transient");
      const content = items.get(id);
      return content === undefined
        ? undefined
        : { content, contentHash: content, modifiedAt: "same timestamp" };
    },
  };
  const params = {
    adapter,
    state,
    store,
    embeddingProvider: {
      id: "fake",
      model: "fake",
      dimensions: 1,
      async embedQuery() {
        return [1];
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => [1]);
      },
    },
    chunkTokens: 100,
    chunkOverlap: 0,
    maxItemsPerSync: 2,
  };
  expect(await runDurableSync(params)).toMatchObject({ enumerated: 2, processed: 1, failed: 1 });
  // A new invocation reconstructs all progress from state, not local memory.
  expect(await runDurableSync(params)).toMatchObject({
    enumerated: 1,
    processed: 1,
    failed: 1,
    reachedEnd: true,
  });
  expect(indexed.get("3")).toBe("three");
  fail = false;
  items.delete(1);
  indexed.set("1", "stale");
  expect(await runDurableSync(params)).toMatchObject({ processed: 1, failed: 0 });
  expect(indexed.has("1")).toBe(false);
  expect(queue).toEqual([]);
});

test("SQLite persists cursor and queued typed ids across reopening", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-sync-"));
  try {
    const file = path.join(dir, "index.db");
    const first = await SemanticIndexStore.open(file, 1);
    if (!first.available) throw new Error(first.reason);
    await first.store.checkpoint("cursor-1", JSON.stringify(7));
    await first.store.checkpoint("cursor-2", JSON.stringify("7"));
    await first.store.defer(JSON.stringify(7));
    first.store.close();
    const second = await SemanticIndexStore.open(file, 1);
    if (!second.available) throw new Error(second.reason);
    expect(await second.store.getCursor()).toBe("cursor-2");
    expect(await second.store.pending(10)).toEqual(['"7"', "7"]);
    second.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite retry after restart retains existing index and indexes current content", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-run-"));
  try {
    const file = path.join(dir, "index.db");
    const open = async () => {
      const result = await SemanticIndexStore.open(file, 1);
      if (!result.available) throw new Error(result.reason);
      return result.store;
    };
    let failing = true;
    let content = "old";
    const adapter = {
      async *listChanges(cursor: string | undefined) {
        if (!cursor) yield { cursor: "1", id: 1 };
      },
      async getCurrent(_id: number) {
        if (failing) throw new Error("offline");
        return { content, contentHash: content, modifiedAt: "tied" };
      },
    };
    const provider = {
      id: "fake",
      model: "fake",
      dimensions: 1,
      async embedQuery() {
        return [1];
      },
      async embedBatch(texts: string[]) {
        return texts.map(() => [1]);
      },
    };
    const first = await open();
    first.upsertSource("existing", "keep", "tied", []);
    const params = {
      adapter,
      embeddingProvider: provider,
      chunkTokens: 100,
      chunkOverlap: 0,
      maxItemsPerSync: 1,
    };
    expect((await runDurableSync({ ...params, store: first, state: first })).failed).toBe(1);
    first.close();
    failing = false;
    content = "new";
    const second = await open();
    expect((await runDurableSync({ ...params, store: second, state: second })).processed).toBe(1);
    expect(second.getSourceContentHash("1")).toBe("new");
    expect(second.getSourceContentHash("existing")).toBe("keep");
    expect(await second.pending(10)).toEqual([]);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("durable sync drains queued work and reports a failed change feed", async () => {
  const opened = await SemanticIndexStore.open(":memory:", 1);
  if (!opened.available) throw new Error(opened.reason);
  try {
    await opened.store.checkpoint("old", "1");
    const adapter = {
      async *listChanges(
        _cursor: string | undefined,
      ): AsyncGenerator<{ cursor: string; id: number }> {
        yield { cursor: "new", id: 2 };
        throw new Error("feed offline");
      },
      async getCurrent(_id: number) {
        return { content: "hello", contentHash: "hash", modifiedAt: "tied" };
      },
    };
    const result = await runDurableSync({
      adapter,
      store: opened.store,
      state: opened.store,
      chunkTokens: 10,
      chunkOverlap: 0,
      maxItemsPerSync: 2,
      embeddingProvider: {
        id: "fake",
        model: "fake",
        dimensions: 1,
        async embedQuery() {
          return [1];
        },
        async embedBatch(texts: string[]) {
          return texts.map(() => [1]);
        },
      },
    });
    expect(result).toMatchObject({ feedError: "feed offline", processed: 2, reachedEnd: false });
    expect(await opened.store.pending(10)).toEqual([]);
    expect(opened.store.getSourceContentHash("1")).toBe("hash");
  } finally {
    opened.store.close();
  }
});

test("SQLite checkpoint rolls back the queue when cursor persistence fails", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-atomic-"));
  try {
    const file = path.join(dir, "index.db");
    const result = await SemanticIndexStore.open(file, 1);
    if (!result.available) throw new Error(result.reason);
    await result.store.checkpoint("first", JSON.stringify(1));
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_cursor BEFORE UPDATE ON semantic_durable_cursor BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    await expect(result.store.checkpoint("second", JSON.stringify(2))).rejects.toThrow("injected");
    expect(await result.store.getCursor()).toBe("first");
    expect(await result.store.pending(10)).toEqual(["1"]);
    db.close();
    result.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite add-only checkpoint rolls back queue and cursor together", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "add-only-atomic-"));
  try {
    const file = path.join(dir, "index.db");
    const first = await SemanticIndexStore.open(file, 1);
    if (!first.available) throw new Error(first.reason);
    await first.store.startRecovery("add-only");
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_recovery BEFORE UPDATE ON semantic_recovery BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    await expect(first.store.recoveryEnqueue("add-only", "1", "1")).rejects.toThrow("injected");
    first.store.close();
    db.close();
    const second = await SemanticIndexStore.open(file, 1);
    if (!second.available) throw new Error(second.reason);
    expect(await second.store.durableStatus()).toEqual({
      pending: 0,
      recovery: { phase: "add-only", cursor: null },
    });
    second.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite identity rebuild failure rolls back index, vectors and durable progress", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rebuild-atomic-"));
  try {
    const file = path.join(dir, "index.db");
    const opened = await SemanticIndexStore.open(file, 1);
    if (!opened.available) throw new Error(opened.reason);
    const identity = {
      providerId: "p",
      model: "old",
      dimensions: 1,
      chunkTokens: 10,
      chunkOverlap: 0,
    };
    opened.store.rebuild(identity);
    opened.store.upsertSource("a", "hash", "date", [
      { id: "a:1-1", startLine: 1, endLine: 1, text: "hello", hash: "chunk", embedding: [1] },
    ]);
    await opened.store.checkpoint("cursor", '"a"');
    await opened.store.startRecovery("add-only");
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TRIGGER reject_identity BEFORE UPDATE ON semantic_index_meta BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    expect(() => opened.store.rebuild({ ...identity, model: "new" })).toThrow("injected");
    db.close();
    opened.store.close();
    const reopened = await SemanticIndexStore.open(file, 1);
    if (!reopened.available) throw new Error(reopened.reason);
    expect(reopened.store.getIdentity()).toEqual(identity);
    expect(reopened.store.getSourceContentHash("a")).toBe("hash");
    expect(reopened.store.knnSearch([1], 1)).toMatchObject([{ sourceId: "a" }]);
    expect(await reopened.store.getCursor()).toBe("cursor");
    expect(await reopened.store.durableStatus()).toEqual({
      pending: 1,
      recovery: { phase: "add-only", cursor: null },
    });
    reopened.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite identity and vectors stay in the same snapshot during a rebuild", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "snapshot-rebuild-"));
  const file = path.join(dir, "index.db");
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA journal_mode=WAL");
  raw.close();
  const a = await SemanticIndexStore.open(file, 1);
  const b = await SemanticIndexStore.open(file, 1);
  if (!a.available || !b.available) throw new Error("open failed");
  const identity = {
    providerId: "p",
    model: "old",
    dimensions: 1,
    chunkTokens: 10,
    chunkOverlap: 0,
  };
  const upsert = (store: SemanticIndexStore, id: string) =>
    store.upsertSource(id, id, "t", [
      { id: `${id}:1-1`, startLine: 1, endLine: 1, text: id, hash: id, embedding: [1] },
    ]);
  try {
    a.store.rebuild(identity);
    upsert(a.store, "old");
    const original = a.store.knnSearch.bind(a.store);
    a.store.knnSearch = (vector, limit) => {
      b.store.rebuild({ ...identity, model: "new" });
      upsert(b.store, "new");
      return original(vector, limit);
    };
    expect(a.store.searchSnapshot([1], 5, identity, () => {})).toMatchObject([{ sourceId: "old" }]);
  } finally {
    a.store.close();
    b.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite rolls back an add-only enqueue when the writer is killed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "add-only-crash-"));
  const file = path.join(dir, "index.db");
  const opened = await SemanticIndexStore.open(file, 1);
  if (!opened.available) throw new Error(opened.reason);
  await opened.store.startRecovery("add-only");
  opened.store.close();
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const {DatabaseSync} = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE; INSERT INTO semantic_durable_queue(item_id) VALUES ('1'); UPDATE semantic_recovery SET cursor = '1'"); process.stdout.write('ready'); setInterval(() => {}, 1000);`,
      file,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await once(child.stdout, "data");
    child.kill("SIGKILL");
    await once(child, "exit");
    const restarted = await SemanticIndexStore.open(file, 1);
    if (!restarted.available) throw new Error(restarted.reason);
    expect(await restarted.store.durableStatus()).toEqual({
      pending: 0,
      recovery: { phase: "add-only", cursor: null },
    });
    restarted.store.close();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("destructive recovery fails closed without changing existing index", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-recovery-"));
  try {
    const file = path.join(dir, "index.db");
    const open = async () => {
      const result = await SemanticIndexStore.open(file, 1);
      if (!result.available) throw new Error(result.reason);
      return result.store;
    };
    const live = new Set(["a", "b", "c"]);
    const adapter = {
      async *listAll(cursor: string | undefined) {
        for (const id of [...live].sort())
          if (cursor === undefined || id > cursor) yield { cursor: id, id };
      },
      async resolveIndexId(id: string) {
        return live.has(id) ? id : undefined;
      },
    };
    const store = await open();
    store.upsertSource("a", "healthy", "same", []);
    store.upsertSource("z", "stale", "same", []);
    await store.startRecovery();
    await expect(runRecovery(adapter, store, 1)).rejects.toThrow("disabled");
    expect(await store.getRecovery()).toEqual({ phase: "source", cursor: undefined });
    expect(store.getSourceContentHash("a")).toBe("healthy");
    expect(store.getSourceContentHash("z")).toBe("stale");
    expect(await store.pending(10)).toEqual([]);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite sync lock excludes another connection across awaits and releases on errors", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-lock-"));
  try {
    const file = path.join(dir, "index.db");
    const db = new DatabaseSync(file);
    db.close();
    await expect(
      withSqliteSyncLock(file, async () => {
        await Promise.resolve();
        await expect(withSqliteSyncLock(file, async () => {}, 20)).rejects.toThrow(
          "timed out waiting",
        );
        throw new Error("injected");
      }),
    ).rejects.toThrow("injected");
    await expect(withSqliteSyncLock(file, async () => "unlocked")).resolves.toBe("unlocked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory lock timeout does not block later callers", async () => {
  const opened = await SemanticIndexStore.open(":memory:", 1);
  if (!opened.available) throw new Error(opened.reason);
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const first = opened.store.withSyncLock(async () => gate);
    const second = opened.store.withSyncLock(async () => {});
    const failure = expect(second).rejects.toThrow("timed out waiting");
    await vi.advanceTimersByTimeAsync(30_000);
    await failure;
    release();
    await first;
    await expect(opened.store.withSyncLock(async () => "done")).resolves.toBe("done");
  } finally {
    release();
    vi.useRealTimers();
    opened.store.close();
  }
});

test("SQLite sync lock is released when its process dies", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "durable-crash-"));
  const file = path.join(dir, "index.db");
  const db = new DatabaseSync(file);
  db.close();
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const {DatabaseSync} = require('node:sqlite'); const db = new DatabaseSync(process.argv[1] + '.sync-lock'); db.exec('BEGIN EXCLUSIVE'); process.stdout.write('locked'); setInterval(() => {}, 1000);`,
      file,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await once(child.stdout, "data");
    await expect(withSqliteSyncLock(file, async () => {}, 20)).rejects.toThrow("timed out waiting");
    const waiting = withSqliteSyncLock(file, async () => "unlocked");
    child.kill("SIGKILL");
    await once(child, "exit");
    await expect(waiting).resolves.toBe("unlocked");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
