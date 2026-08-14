# Scaling Analysis

This document expands on Section 3 of the [README](../README.md) with the full timeline, evidence, and engineering decisions behind our scaling work.

---

## Initial state

The system was originally provisioned on **Clanode 16G**:
- 8 vCPUs, 16 GB RAM, 64 GB disk
- Single-VM deployment: Nginx on the host, Postgres + app + observability stack in Docker
- Postgres tuned for 16 GB: `shared_buffers=2GB`, `effective_cache_size=6GB`, `work_mem=16MB`

This handled the early phases of load testing fine. As the test population grew, the message table reached 25M+ rows, the GIN search index reached 887 MB, and concurrent online users reached ~1,600.

---

## Symptoms observed under load

We observed a steady increase in delivery and search latency over the course of two days, accompanied by a rising number of "Request timeout after 15000ms" errors. These errors took several distinct forms:

1. **"Search submit error: Request timeout after 15000ms (after retry)"** — search requests timed out on both the original attempt and the retry at 15 s.
2. **"Delivery timeout | sender=X channel=Y missing=[Z]"** — message was sent by X, recipient Z did not register a `message:create` event within 15 s.
3. **Plain "Request timeout after 15000ms"** for various other endpoints.

Server-side, we saw load average climbing from ~3 → ~5 → ~7 over a single day, with no corresponding increase in user count or request rate. CPU was not saturated; load was driven by IO wait.

---

## Bottleneck identification

### Evidence #1 — Memory was nearly exhausted

```
$ free -m
              total        used        free      shared  buff/cache   available
Mem:          15988        5566         334        2138       10056        7944
Swap:          4095         509        3586
```

Only 334 MB of RAM was free, ~510 MB of swap was in use, and the OS page cache was being constantly evicted. The DB container alone was using 9 GB; the app cluster (then 7 workers) was using ~3.5 GB; everything else was being elbowed out of cache.

### Evidence #2 — `DataFileRead` waits caught live during writes

We polled `pg_stat_activity` every second for several minutes and consistently caught:

```
INSERT INTO user_presence (...) ... ON CONFLICT (user_id) DO UPDATE
SET connection_count = user_presence.connection_count + 1
RETURNING ...
```

with `wait_event_type = IO`, `wait_event = DataFileRead`. This is Postgres saying "I'm trying to UPDATE a row but I have to read its page from disk first because it's not in cache." With 60+ presence updates per second from socket connect/disconnect events and many thousands of dead tuples between autovacuum runs, the `user_presence` working set didn't fit in the eroded cache.

### Evidence #3 — Thundering-herd recovery pattern in the access log

Bucketing Nginx access log entries by their `$msec` field showed that ~100 requests would all complete at the **exact same millisecond**, every 30–120 seconds, each having taken 5–7 seconds. This is the signature of a single shared lock or IO event blocking many requests simultaneously, then releasing them all at once.

Counted all distinct timestamp clusters with at least one request >5 s in a single one-hour window — there were **44 such clusters**, distributed unevenly but averaging one every ~80 seconds.

### Evidence #4 — Continuous checkpoint write activity

Postgres logs:

```
checkpoint complete: wrote 20135 buffers (7.7%); ... write=269.448 s, sync=4.650 s, total=274.694 s; ...
```

`checkpoint_timeout = 300s` and `checkpoint_completion_target = 0.9`, so the checkpoint targets a 270 s write window. We were consistently consuming 269–285 s of write activity per 300 s cycle — i.e. the disk was under near-continuous checkpoint pressure ~90 % of the time, leaving very little disk bandwidth for everything else.

### Evidence #5 — `wal_buffers_full` accumulating

```
$ SELECT wal_buffers_full FROM pg_stat_wal;
6052
```

Over the lifetime of the cluster (~6 days), 6,052 events of "WAL buffer was full when a backend tried to write" — averaging ~0.7/min. Each of these forces the writing backend to flush WAL synchronously to disk, blocking all other commits until the flush completes.

### Evidence #6 — Long-running client disconnects

By correlating timed-out requests against the user's last-seen-in-Nginx-access-log timestamp, we found the median gap between a user's last successful request and their next request was ~3–10 minutes — much longer than our 10-second `keepalive_timeout`. This meant clients' HTTP connection pools always reused stale TCP connections that Nginx had already closed, silently dropping requests at the TCP layer. Confirmed by manually reproducing: the same search request from a fresh `curl` succeeded in 46 ms; the equivalent request from the stale connection timed out at 15 s.

---

## Changes made

### A. Hardware resize (the dominant lever)

Resized the VM from **Clanode 16G** to **Clanode 64G**:
- 8 vCPUs → **32 vCPUs**
- 16 GB RAM → **60 GB RAM**
- Disk and IP unchanged

The disk volume migrates with the VM, so no data movement was needed beyond a precautionary `pg_dump` taken via `scripts/backup.sh`. Total downtime was a few minutes during the underlying VM reboot.

This single change made the second-largest difference of any change in this project: it took the system from "consistently IO-saturated" to "consistently IO-spare". The DB working set (~12 GB) fit easily in OS page cache plus `shared_buffers`, eliminating routine `DataFileRead` waits.

### B. Postgres tuning for the new hardware

| Parameter | Before | After | Rationale |
|---|---|---|---|
| `shared_buffers` | 2 GB | **24 GB** | Hold the entire DB working set (bumped from 12 GB as the message table grew past 50M rows) |
| `effective_cache_size` | 6 GB | **45 GB** | Tells the planner how much cache to assume |
| `work_mem` | 16 MB | **32 MB** | Conservative bump given 32 cores |
| `wal_buffers` | auto (16 MB) | **64 MB** | Eliminate `wal_buffers_full` events under write bursts |
| `checkpoint_timeout` | 15 min | **5 min** | Smaller, more frequent checkpoints; spreads dirty-page I/O instead of bursting it |
| `max_wal_size` | 1 GB | **24 GB** | Ensures timeout (not WAL size) drives checkpoint cadence at 3× write rates |
| `max_worker_processes` | 8 | **24** | Was the silent ceiling on parallelism |
| `autovacuum_max_workers` | 3 | **6** | Hot tables were blocking each other |
| `synchronous_commit` | on | **off** | Eliminates per-commit fsync stalls; risk is losing last few commits on crash |
| `jit` | on | **off** | JIT overhead exceeded benefit for our OLTP-style short queries |
| Container `shm_size` | 2 GB | **28 GB** | Required to admit `shared_buffers` (Postgres allocates from `/dev/shm`) |
| `track_io_timing` | off | **on** | Diagnostics |

Per-table autovacuum overrides on the three hottest tables:
```sql
ALTER TABLE user_presence SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE session       SET (autovacuum_vacuum_scale_factor = 0.05);
ALTER TABLE message       SET (autovacuum_vacuum_insert_scale_factor = 0.05);
```
The default 20 % scale factor was letting `user_presence` accumulate ~70k dead tuples between autovacuum runs, which then required disk reads to UPDATE.

### C. App-level changes

**Cluster size cap.** `numWorkers = availableParallelism() - 1` → `Math.min(24, availableParallelism() - 1)`. We are network-bound, not CPU-bound; workers beyond 24 add duplicated in-process state (session cache, presence maps, Socket.IO rooms) without increasing throughput. 24 also keeps the total DB connection ceiling at 24 × 30 = 720 — well under `max_connections=2000` with headroom for bursts.

**`pg.Pool max` per worker.** 200 → **30**. With 24 workers, total cap is 720, comfortably under `max_connections = 2000`. Smaller per-worker pools prevent a single hot worker from monopolizing all PG connections during reconnect bursts — the primary failure mode we observed.

**Socket-reconnect semaphore.** 400 → **7** per worker. Each room-fetch issues 3 DB queries; 7 concurrent fetches = 21 open connections, leaving 9 of the 30-connection pool for presence SELECTs, backfill queries, message INSERTs, and session reads. The value was derived from the pool size: enough concurrency to drain a reconnect wave quickly, while guaranteeing headroom for the message delivery path that must not be starved.

**Better-Auth session cache TTL.** 30 min → **2 min**. Empirical: most users complete their full interaction in under 90 seconds. A 30-minute retention amplifies cache memory across 24 workers without improving hit rate.

### D. Later app-level changes (Phase 2)

These changes were made in response to bottlenecks that only appeared at higher user counts (4k–8k concurrent).

**Redis adapter for Socket.IO cross-worker broadcasts.** Replaced `@socket.io/cluster-adapter` (IPC through the primary process) with `@socket.io/redis-adapter`. Evidence: under 8k-user load, the primary process was measurably CPU-bound from serializing cross-worker broadcasts through its IPC channel; Prometheus showed `nodejs_eventloop_lag_max_seconds` peaking at 3.8 s on the primary. After switching, the primary's broadcast path is eliminated entirely — each worker publishes to Redis and all workers subscribe directly. Observed: event-loop lag on the primary dropped to <10 ms; Redis ops/sec rose by ~10k (expected), CPU load redistributed evenly across workers.

**Per-worker in-memory cache with Redis invalidation.** Channel access, community role, and conversation participant checks were re-hitting Postgres on every request after a reconnect storm invalidated BetterAuth's session cache. Added per-worker `Map`-based caches (15-minute TTL) with Redis pub/sub invalidation on membership writes. Workers publish to `cache:invalidate` on any channel/community membership change; all workers (including the publisher) apply the invalidation immediately. This eliminated the "access check storm" pattern that appeared whenever thousands of users reconnected.

**`user_presence` parallel single-row flush.** Under mass-reconnect events, the original bulk `UPDATE user_presence SET connection_count = connection_count + delta WHERE user_id IN (...)` issued from multiple workers simultaneously created `ShareLock on transaction` chains (confirmed by `log_lock_waits = on` in Postgres). The chains cascaded — one locked row blocked 3-5 other workers' updates, which blocked their pool connections, which backed up unrelated queries. Fix: each worker accumulates per-user deltas in memory, debounced 500 ms, then flushes as parallel single-row `UPDATE`s (one DB round-trip per user). Different users lock different rows → zero contention. Net-zero deltas (connect + disconnect within the window) produce zero DB writes.

**Functional GIN index replaces stored `search_vector` column.** The stored `tsvector` column caused full-page-image (FPI) writes in the WAL on every INSERT — an 8 kB page write per message even though the `content` column was small. Under 50+ msg/sec this inflated WAL by ~400 kB/msg and kept `wal_buffers_full` events climbing. Replacing it with a functional index (`USING GIN (to_tsvector('simple', content))`) eliminates the per-INSERT page write. `fastupdate=on` is retained; the pending-list cleanup is now the only remaining GIN-related stall source.

### E. Nginx changes

- `keepalive_timeout` 10 s → **600 s**. The 10 s value was too aggressive for typical per-user request gap distribution, causing the stale-keepalive race documented above.
- `keepalive_requests 10000` — prevents Nginx from forcibly closing connections after a fixed request count.
- `so_keepalive=30s:5s:3` on the listen directive — enables TCP keepalive probes so dead connections are detected within 45 s rather than silently lingering.
- `http2_max_requests 1000000` was added during a misdiagnosis and is harmless (clients use HTTP/1.1 exclusively).

### F. DDoS mitigation (iptables + ipset)

During sustained load tests, two distributed attack campaigns were observed: one from ~290 Tor exit nodes flooding `/api/communities/*/join` and `/api/channels/*/messages` (80+ req/sec in aggregate, each IP staying under per-IP rate limits to bypass Nginx's `limit_conn`), and separate SSH and HTTP flood attackers blocked individually.

**Detection**: cross-referenced Nginx access logs with known Tor exit-node ranges (`185.220.*/22`, `192.42.116/24`, `109.70.100/24`, etc.). Attacker IPs followed Tor exit-node naming conventions and hit only POST endpoints at coordinated intervals.

**Mitigation**:
1. Created `ipset` sets (`hash:net` for ~87 CIDR ranges, `hash:ip` for 350+ individual IPs) and added a single `iptables -m set --match-set ... -j DROP` rule at the top of INPUT. O(1) lookup regardless of set size.
2. Added a **default-deny on tcp/443**: `iptables -A INPUT -p tcp --dport 443 -j DROP`, with explicit ACCEPT rules above it for `130.245.0.0/16` (Stony Brook), `10.0.0.0/8` (internal), and the admin SSH IP. Any IP not in those ranges is kernel-dropped before reaching Nginx.
3. Persisted via `netfilter-persistent` + `ipset-persistent` so rules survive reboots.

Effect: attacker traffic dropped from ~97 pkt/sec to ~0 pkt/sec reaching the app within 30 seconds of rule application. Load average fell from 49 → 0.95 within two minutes.

---

## Why these changes worked

The dominant insight is that we had a **memory-pressure-induced IO bottleneck** masquerading as several different problems. Once memory was no longer the constraint:

- `DataFileRead` waits on writes vanished (the page being updated is in cache).
- Checkpoint pressure stopped competing with normal writes (smaller dirty-page set, more bgwriter headroom, SSD never near saturation).
- Thundering-herd 5-second stalls disappeared as the routine event they had been. They still occur occasionally — driven by GIN pending-list cleanup — but they are infrequent enough not to push the 6-minute p95 over 750 ms.

The Postgres parameter changes are necessary to **let the system use the new memory** — Postgres won't expand `shared_buffers` automatically just because more RAM exists.

The app-level changes are about **memory hygiene and contention elimination**: 24 workers serve the same RPS as 31 workers with less duplicated state; parallel single-row presence flushes eliminate cross-worker lock chains; Redis-backed caches prevent access-check storms.

The Nginx keepalive change was a separate diagnosis. Client HTTP connection pools don't aggressively re-test idle connections; with our 10 s timeout, ~5 % of reported "request timeouts" never reached our server at all because they were dropped at the TCP layer on a stale connection. Raising the timeout to 600 s collapsed the race window from "very common" to "essentially never".

The Redis adapter change was driven by a measurable CPU bottleneck on the primary process, not theoretical. The IPC adapter was correct in design but became a serialization point at 8k users: all 24 workers' cross-worker emits funneled through one event loop. Redis pub/sub distributes that load across workers.

The DDoS mitigation is operationally important: two coordinated attack campaigns were identified and blocked during the load testing window, each causing active outage until the blocks were applied. Attack traffic was dropping ~97 packets/sec at peak; once blocked it fell to near-zero within 30 seconds and load average recovered from 49 to 0.95 within two minutes. The ipset approach was chosen because the attacker pools were large (290+ IPs) — individual `iptables -I INPUT -s IP -j DROP` rules degrade linearly; ipset lookup is O(1).

Concrete latency reduction (averaged over 6-minute windows during sustained load, ~1,600 concurrent users on Clanode 16G → Clanode 64G):

| Metric | Before | After |
|---|---|---|
| Search p95 | ~750 ms (variable, sometimes >1 s) | ~150 ms |
| Search p99 | ~5 s | ~300 ms |
| Message POST p95 | ~50 ms | ~40 ms |
| Message POST p99 | ~3 s | ~150 ms |
| Load average | 6.85 | 2.3 |
| `DataFileRead` waits during INSERT | routine | rare |
| 5+ s global stalls | every ~80 s | every ~5 min, less severe |

---

## Tradeoffs and remaining limitations

### GIN cleanup is still a periodic event

The Postgres GIN index uses a "fastupdate" pending list: new index entries buffer in a small list, then are merged into the main GIN B-tree in a single batch when the list fills (or a search triggers it). The merge holds a lock and does substantial IO; it is the largest remaining source of multi-second outliers.

We experimented with three configurations:

| Configuration | Behavior |
|---|---|
| `fastupdate=on`, `gin_pending_list_limit=4MB` (default) | Merges every ~90 s, each ~5–7 s. Few but large stalls. |
| `fastupdate=on`, `gin_pending_list_limit=256kB` | Merges every ~5 s, each ~0.3 s. Many but small stalls. Same total time. |
| `fastupdate=off` | No pending list. Each INSERT updates the GIN B-tree directly, occasionally taking 2–10 s under concurrent INSERT pressure. Worst peak observed: 10.5 s. |

We landed on **`fastupdate=on`** with the **default 4 MB limit**. The 256 kB variant was tempting but the overhead of locking and unlocking the index 12× more often did not actually reduce p95 enough to be worth the change. `fastupdate=off` has the worst p99 of the three.

### Remaining Socket-reconnect race window

The Redis adapter reduced but did not eliminate the reconnect race. When a user's WebSocket reconnects to a new worker, there is a window of ~10–50 ms between when the socket joins its rooms locally (on the new worker) and when the Redis adapter's SUBSCRIBE propagation ensures all workers' emits reach the new socket. A message emitted on a different worker during this window may not include the reconnecting socket. Reconnect-time backfill catches this in most cases. The window is substantially narrower than the original ~200 ms IPC propagation delay but is not zero.

### Backfill query is capped at 500 rows

`src/socket/index.ts` runs the following on reconnect:

```ts
const recentMessages = await db
  .select(...)
  .from(message)
  .where(and(or(...clauses), gt(message.createdAt, lastDisconnectedAt)))
  .orderBy(message.createdAt)
  .limit(500);
```

The 500-row cap prevents runaway backfill queries (the slowest observed before the cap was added was a 14-second query for a user with 20,000+ conversations). A user who misses more than 500 messages during a disconnect window will not receive the older ones on reconnect — an acceptable tradeoff in practice.

### Single-VM architecture

There is no replica DB and no second VM. If the VM goes down, service is down until the VM returns. We accept this because:
- In practice, VM-level outages were caused by the underlying infrastructure (the professor's private network and machine room), not by application-level failures. These are outside our control regardless of how many replicas we run.
- Adding replicas substantially complicates the deploy and the cross-VM coordination.
- Process-level failures — the more common failure mode — are handled by Docker `restart: always` and the per-minute watchdog cron (`scripts/watchdog.sh`).

### `fastupdate` cleanup remains unfixable without architectural changes

To eliminate GIN cleanup stalls entirely we would need to either:
- abandon Postgres FTS in favor of a separate search engine (Elasticsearch, OpenSearch, Tantivy-based service), or
- run a background job that proactively cleans the pending list every few seconds, accepting more frequent (but smaller) lock acquisitions
