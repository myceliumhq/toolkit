import { encodeDurableId } from "./durable-sync.js";

/**
 * A recovery scan is separate from the change feed. The source cursor must
 * traverse a stable ID order without skipping surviving IDs; repeating scans
 * covers IDs inserted before a cursor while a previous scan was running.
 */
export interface AddOnlyRecoveryAdapter<TId extends string | number> {
  listAll(cursor: string | undefined): AsyncIterable<{ cursor: string; id: TId }>;
}

export interface RecoveryAdapter<TId extends string | number> extends AddOnlyRecoveryAdapter<TId> {
  // Resolve the index's string ID to its typed source ID. Undefined is an
  // authoritative deletion; lookup errors must throw, never return undefined.
  resolveIndexId(sourceId: string): Promise<TId | undefined>;
}

export interface RecoveryState {
  startRecovery(phase?: "source" | "add-only"): Promise<void>;
  getRecovery(): Promise<
    { phase: "source" | "index" | "add-only"; cursor: string | undefined } | undefined
  >;
  // The enqueue and the cursor update must commit together.
  recoveryEnqueue(
    phase: "source" | "index" | "add-only",
    cursor: string,
    id: string,
  ): Promise<void>;
  recoveryAdvance(phase: "source" | "index" | "done", cursor: string | undefined): Promise<void>;
  indexIdsAfter(cursor: string | undefined, limit: number): Promise<string[]>;
  deleteSource(sourceId: string): void | Promise<void>;
}

// Requires the same exclusive runner lock as incremental sync. Deletions are
// rechecked by ID and committed before advancing, so a crash repeats the check.
export async function runRecovery<TId extends string | number>(
  _adapter: RecoveryAdapter<TId>,
  _state: RecoveryState,
  _limit: number,
): Promise<{ checked: number; complete: boolean }> {
  throw new Error("destructive durable recovery is disabled");
}

export async function runAddOnlyRecovery<TId extends string | number>(
  adapter: AddOnlyRecoveryAdapter<TId>,
  state: RecoveryState,
  limit: number,
): Promise<{ checked: number; complete: boolean }> {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("invalid recovery limit");
  const progress = await state.getRecovery();
  if (!progress) return { checked: 0, complete: true };
  if (progress.phase !== "add-only") throw new Error("another recovery mode is active");
  let checked = 0;
  const iterator = adapter.listAll(progress.cursor)[Symbol.asyncIterator]();
  try {
    while (checked < limit) {
      const next = await iterator.next();
      if (next.done) {
        await state.recoveryAdvance("done", undefined);
        return { checked, complete: true };
      }
      await state.recoveryEnqueue("add-only", next.value.cursor, encodeDurableId(next.value.id));
      checked++;
    }
  } finally {
    await iterator.return?.();
  }
  return { checked, complete: false };
}
