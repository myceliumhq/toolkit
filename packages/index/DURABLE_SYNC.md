# Opt-in durable sync

Durable sync and add-only recovery are opt-in APIs; installing this package
does not migrate an adapter or schedule recovery. Adapters and their hosts must
explicitly implement and use the contracts below. Synthetic end-to-end tests
have exercised local Sig and Paperless integration prototypes, not every
deployed version. The Tri adapter has not been validated for this protocol.
Do not mix this package with older processes or direct store writers: they do
not participate in its locks.

## Add-only recovery

Both index handles also expose `getSourceContentHash(sourceId)` for the
last committed indexed hash, or `undefined` if the source is absent. SQLite
returns the value directly; PostgreSQL returns a promise. This read does not
acquire the sync lock: a concurrent sync, deletion, or source update can occur
before or after the read. The hash attests only to the last indexed version;
it is neither an authorization check nor an atomic guarantee about a later
source lookup or search result. This library does not enforce per-caller
authorization; callers must enforce their own authorization before disclosure.
It does not check the handle's index identity; do not use it as evidence that
the handle is current. Guarded writes and searches check identity. A search
reads identity and vectors in one database snapshot, independent of the sync
lock: it either uses a consistent pre-rebuild snapshot or rejects a stale
handle. Legacy search fails open to `[]` and warns instead. Reopen stale
handles deliberately; opening with an old configuration can itself rebuild.

For failure-aware searches, both handles expose `searchStrict(term, limit)`,
which resolves to `SemanticMatch[]` and rejects on embedding, index, or query
timeout errors. An empty or undefined term returns `[]` without a query. The
existing `search(term, limit, logger?)` remains fail-open and returns `[]` on
those errors. A timed-out embedding or pool waiter cannot start a vector query
later, but the timeout cannot cancel embedding or a database query already in
flight. A timed-out PostgreSQL pool waiter can remain queued until it receives
and releases a connection, but it does not start a database query. Each index
handle permits at most four queued PostgreSQL search connection acquisitions;
requests that can use idle or new pool connections do not count toward this
queue limit. When the pool is saturated, additional searches fail immediately
instead of joining the queue. The bound includes expired waiters until they
receive and release a connection, so new searches can be rejected while those
waiters drain. Strict search rejects; legacy search returns `[]` and warns. If connection attempts never
settle, capacity remains exhausted until the pool recovers or is closed.
Synchronous SQLite queries can block the event loop past the deadline and only
reject after they return. Neither search method authorizes results or makes a
hash check atomic with search.

Use this path when the source cannot authoritatively distinguish a deletion
from an inaccessible item. Both index handles support:

```ts
await index.startAddOnlyRecovery(); // starts or resumes an add-only scan
await index.recoverAddOnly(adapter); // { checked, complete }; bounded per call
await index.drainAddOnly(adapter); // { enumerated, processed, failed, reachedEnd }
await index.durableStatus(); // { pending, recovery: null | { phase, cursor } }
```

`adapter.listAll(cursor)` yields `{ cursor, id }` in stable order after an
exclusive opaque cursor. `adapter.getCurrent(id)` returns current
`{ content, contentHash, modifiedAt }`, returns `undefined`, or throws. It does
not need `resolveIndexId` or a change feed. Each scan checkpoint and queue
insertion commit together. The add-only drain treats both an error and an absent result
as retryable failures; neither deletes a stored entry. No deletion sweep or
reconciliation is performed by these methods. A running add-only scan cannot
be resumed as a destructive scan, or vice versa.

`durableStatus` is a point-in-time database snapshot; `pending` counts all
queued IDs, including failures and work from other durable operations.
`recovery` is null when no scan is active, whether one finished or never
started; it does not prove the queue is empty or that the index is complete.
The caller must repeatedly start scans and drain work with `drainAddOnly`.
When absence is ambiguous, **never use `syncDurable` or `drainDurable`**:
both delete an indexed entry when `getCurrent` returns `undefined`. Do not
invoke reconciliation, destructive sync, or older writers in this situation.
The add-only API is not a global read-only policy: identity changes can still
rebuild the index, and other APIs retain their existing deletion behavior.
`maxItemsPerSync` bounds yielded IDs and queued attempts, not the cost or size
of a source request; an adapter that fetches its full ID list per call remains
unbounded on the source side. Concurrent source changes can require a later
scan to converge.

Both index handles provide `syncDurable(adapter, logger?)` and
`drainDurable(adapter, logger?)`. `startDurableRecovery()` and
`recoverDurable()` reject: destructive durable recovery is disabled until
failed index-ID resolutions have durable, bounded retry handling. The older
`reconcile()` API is separate and can still delete entries.

```ts
interface DurableSourceAdapter<TId extends string | number> {
  listChanges(cursor: string | undefined): AsyncIterable<{ cursor: string; id: TId }>;
  getCurrent(id: TId): Promise<{ contentHash: string; modifiedAt: string; content: string } | undefined>;
}
```

For `syncDurable` and `drainDurable`, `undefined` means authoritatively absent
and causes deletion; an inaccessible or unknown item must throw instead. Do not
use either method for sources where absence is ambiguous.

All cursors are opaque and exclusive. The change feed must never insert a
later change before an already issued cursor and must include deletions. The
recovery listing must traverse surviving IDs in a stable order. Both must avoid
skipping records at page boundaries. Lookups must throw on errors; `undefined`
means authoritatively absent. Content and hash must describe the same version.
IDs are strings or safe integers and must be unique after string conversion.

Starting add-only recovery is idempotent while a sweep is active. Each recovery
call enqueues at most `maxItemsPerSync` IDs; call until `complete`, then continue
calling `drainAddOnly` to drain retries. `drainAddOnly` requires only
`getCurrent` and does not read the change feed; this permits recovery-only
sources with periodic full sweeps.
Completion describes the scan, not the queue. Repeated recovery sweeps are
required to catch changes or late insertions missed during a previous scan.
Existing index entries are not cleared by add-only recovery. Source changes
racing a lookup can require a later sweep; this is eventual, not snapshot
consistency.

If the change feed throws, `syncDurable` still attempts pending items and returns
`feedError` with the error message and `reachedEnd: false`. Storage failures
still reject the call. Callers must inspect `feedError` and retry; it is not
included in the item failure count.

The file-backed SQLite lock uses a separate `*.sync-lock` SQLite database;
all cooperating processes must use the same canonical index file and support
SQLite filesystem locking. PostgreSQL uses a session advisory lock scoped to
the database and index schema. SQLite file-lock contention waits asynchronously
for up to 30 seconds. PostgreSQL same-handle calls queue locally for up to 30
seconds before acquiring a pool connection; after acquiring one, they wait up
to another 30 seconds for the database advisory lock. Neither limit bounds
network or pool waits. Overlapping in-memory SQLite operations wait in order
with a 30-second limit. A timed-out operation fails closed; a lost PostgreSQL
lock session causes its work to fail rather than continue on another client.
Adapter callbacks must not await another write operation on the same index: a
reentrant operation cannot acquire the lock until its caller returns and will
time out. These locks cover handle-level sync, recovery, reconcile, and identity
initialization; they do not protect direct store access, older package versions,
or other tools.
An open that times out or encounters an error returns `{ available: false, reason }`;
callers should retry startup rather than remove locks, clear state, or treat the
index as empty. Before upgrading a deployment, stop all older writers and
verify its adapter's enumeration, scheduling, retry reporting, and authorization
end to end. A package release alone does not enable these integrations.
The legacy `sync()` API is not the durable protocol: its timestamp watermark
can skip failed items and may fail to advance through large timestamp ties.
