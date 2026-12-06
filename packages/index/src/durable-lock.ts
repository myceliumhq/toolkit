import { realpathSync } from "node:fs";
import type pg from "pg";
import { requireNodeSqlite } from "./host.js";

export const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 25;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class LocalSyncLock {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = previous.then(() => gate);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("@myceliumhq/index: timed out waiting for sync lock")),
            LOCK_WAIT_MS,
          );
        }),
      ]);
      return await fn();
    } finally {
      clearTimeout(timer);
      release();
    }
  }
}

// The lock is held in a separate SQLite database, so index transactions can
// commit while the OS releases this lock automatically if the process dies.
export async function withSqliteSyncLock<T>(
  indexPath: string,
  fn: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  if (indexPath === ":memory:") throw new Error("durable sync requires a file-backed SQLite index");
  const { DatabaseSync } = requireNodeSqlite();
  const lock = new DatabaseSync(`${realpathSync(indexPath)}.sync-lock`);
  try {
    lock.exec("PRAGMA busy_timeout = 0");
    const deadline = performance.now() + waitMs;
    while (true) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("errcode" in error) ||
          (error.errcode !== 5 && error.errcode !== 6)
        )
          throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error("@myceliumhq/index: timed out waiting for sync lock");
        await delay(Math.min(LOCK_RETRY_MS, remaining));
      }
    }
    try {
      return await fn();
    } finally {
      lock.exec("ROLLBACK");
    }
  } finally {
    lock.close();
  }
}

// All database writes inside fn must use this client, not the pool: losing the
// lock session must also make further writes fail.
export async function withPostgresSyncLock<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  const client = await pool.connect();
  let locked = false;
  let connectionError: Error | undefined;
  const onError = (error: Error) => {
    connectionError = error;
  };
  client.on("error", onError);
  try {
    const deadline = performance.now() + waitMs;
    while (!locked) {
      if (connectionError) throw connectionError;
      const result = await client.query(
        "SELECT pg_try_advisory_lock(hashtextextended(current_schema() || '.mycelium-semantic-sync', 0)) AS locked",
      );
      locked = result.rows[0].locked;
      if (!locked) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error("@myceliumhq/index: timed out waiting for sync lock");
        await delay(Math.min(LOCK_RETRY_MS, remaining));
      }
    }
    const value = await fn(client);
    await client.query("SELECT 1");
    if (connectionError) throw connectionError;
    return value;
  } catch (error) {
    connectionError ??= error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    if (locked) {
      try {
        await client.query(
          "SELECT pg_advisory_unlock(hashtextextended(current_schema() || '.mycelium-semantic-sync', 0))",
        );
      } catch {
        // A broken session has already lost its advisory lock.
      }
    }
    client.release(connectionError);
    client.off("error", onError);
  }
}
