import { expect, test, vi } from "vitest";
import { searchSemantic, searchSemanticStrict } from "./search.js";
import type { IndexStore } from "./store.js";

test("strict search propagates embedding and store failures while legacy search fails open", async () => {
  const error = new Error("embedding failed");
  const warn = vi.fn();
  const provider = {
    id: "fake",
    model: "fake",
    dimensions: 1,
    embedQuery: vi.fn().mockRejectedValue(error),
    async embedBatch() {
      return [];
    },
  };
  const store = { knnSearch: vi.fn() } as unknown as IndexStore;
  const deps = { embeddingProvider: provider, store, queryTimeoutMs: 100, logger: { warn } };
  await expect(searchSemanticStrict(deps, "query", 2)).rejects.toBe(error);
  expect(warn).not.toHaveBeenCalled();
  expect(await searchSemantic(deps, "query", 2)).toEqual([]);
  expect(warn).toHaveBeenCalledOnce();
  provider.embedQuery.mockResolvedValue([1]);
  const storeError = new Error("index failed");
  vi.mocked(store.knnSearch).mockRejectedValue(storeError);
  await expect(searchSemanticStrict(deps, "query", 2)).rejects.toBe(storeError);
  expect(await searchSemanticStrict(deps, undefined, 2)).toEqual([]);
});

test("strict search rejects on timeout", async () => {
  vi.useFakeTimers();
  try {
    const deps = {
      embeddingProvider: {
        id: "fake",
        model: "fake",
        dimensions: 1,
        embedQuery: () => new Promise<number[]>(() => {}),
        async embedBatch() {
          return [];
        },
      },
      store: { knnSearch: vi.fn() } as unknown as IndexStore,
      queryTimeoutMs: 10,
    };
    const result = searchSemanticStrict(deps, "query", 1);
    const assertion = expect(result).rejects.toThrow("timed out after 10ms");
    await vi.advanceTimersByTimeAsync(10);
    await assertion;
  } finally {
    vi.useRealTimers();
  }
});

test("strict search rejects a blocking index query that finishes after the deadline", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(11);
  try {
    const deps = {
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
      store: { knnSearch: () => [] } as unknown as IndexStore,
      queryTimeoutMs: 10,
    };
    await expect(searchSemanticStrict(deps, "query", 1)).rejects.toThrow("timed out after 10ms");
  } finally {
    clock.mockRestore();
  }
});
