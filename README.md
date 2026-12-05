# toolkit

Shared runtime packages behind [myceliumhq](https://github.com/myceliumhq)'s agent-facing CLIs.

| Package | What it is |
|---|---|
| [`@myceliumhq/toolkit`](./packages/toolkit) | Exit codes, JSON/table output, env config loading, Commander.js wiring, doctor-check runner |
| [`@myceliumhq/embed`](./packages/embed) | Embedding client for any OpenAI-compatible endpoint, with an opt-in local CPU fallback |
| [`@myceliumhq/index`](./packages/index) | Semantic index with SQLite or PostgreSQL storage, incremental sync, and hybrid lexical/semantic search |
| [`@myceliumhq/mcp`](./packages/mcp) | Bridges agent-tool factories onto a standalone MCP server, over stdio and Streamable HTTP |

These are the building blocks [`tri`](https://github.com/myceliumhq/tri), [`ppl`](https://github.com/myceliumhq/ppl), and [`semanticd`](https://github.com/myceliumhq/semanticd) are built on. Each is independently usable outside that context too.

### PostgreSQL index

`openPostgresSemanticIndex({ ...config, connectionString })` accepts the same settings as `openSemanticIndex`, replacing `dbPath` with a PostgreSQL connection string. It returns the same available/unavailable result and exposes `sync`, `search`, and `reconcile`; unlike SQLite, `sourceCount()` and `close()` must be awaited. PostgreSQL uses exact full-scan cosine search and does not require pgvector. Use a dedicated database or schema (set `search_path` in the connection string): the `semantic_*` tables belong to one index, and changing its embedding or chunking identity deletes the stored index and watermark. Run the PostgreSQL integration test with `TEST_POSTGRES_URL` set to a database where the test user can create and drop a schema.

## Develop

```bash
pnpm install
pnpm run build
pnpm run test
```
