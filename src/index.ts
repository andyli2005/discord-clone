import cluster from "node:cluster";
import { availableParallelism } from "node:os";
import { createServer } from "node:http";
import { setupMaster, setupWorker } from "@socket.io/sticky";
import { createAdapter } from "@socket.io/redis-adapter";
import { unlinkSync, chmodSync } from "node:fs";

const PORT = Number(process.env.PORT) || 8080;
const SOCKET_PATH = process.env.SOCKET_PATH || "";

if (cluster.isPrimary) {
  // Cap was 12 originally to limit cluster-IPC fan-out load on the primary;
  // post-Phase-2 (Redis adapter) the primary is no longer in the broadcast path,
  // so we can scale higher. 24 workers across 32 cores halves per-worker
  // event-loop queueing under bursty broadcast load. Pool=30/worker × 24 = 720
  // connections, well under PG max_connections=2000.
  const numWorkers = Math.min(24, Math.max(1, availableParallelism() - 1));
  console.log(`Primary ${process.pid} starting ${numWorkers} workers`);

  // Aggregated metrics server — collects metrics from all workers via IPC.
  // Prometheus scrapes http://app:9091/metrics (or 127.0.0.1:9091 from host).
  const METRICS_PORT = Number(process.env.METRICS_PORT) || 9091;
  const { AggregatorRegistry } = await import("prom-client");
  const aggRegistry = new AggregatorRegistry();
  const metricsHttpServer = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      try {
        const metrics = await aggRegistry.clusterMetrics();
        res.writeHead(200, { "Content-Type": aggRegistry.contentType });
        res.end(metrics);
      } catch {
        res.writeHead(500);
        res.end();
      }
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  metricsHttpServer.listen(METRICS_PORT, "0.0.0.0", () => {
    console.log(`Metrics server listening on :${METRICS_PORT}`);
  });

  // Reset stale presence counts BEFORE forking workers — safe because Nginx hasn't
  // switched to this container yet (health check hasn't passed), so no clients can
  // connect and there is no race condition with incoming connections.
  try {
    const { pool, ensureSearchIndexes } = await import("./db/index.js");
    // Setting last_disconnected_at = NOW() bounds post-deploy backfills to messages
    // posted during the deploy window. Without this, users who were continuously
    // online before the deploy backfill from their previous fully-disconnected
    // timestamp (potentially hours/days ago).
    await pool.query("UPDATE user_presence SET connection_count = 0, active_count = 0, last_disconnected_at = NOW() WHERE connection_count > 0 OR active_count > 0");
    // Ensure every user has a user_presence row so workers' bulk flush only ever runs UPDATE,
    // never INSERT — eliminates the cross-worker ON CONFLICT lock convoy on user_presence_pkey.
    await pool.query(`INSERT INTO user_presence (user_id) SELECT id FROM "user" ON CONFLICT (user_id) DO NOTHING`);
    await ensureSearchIndexes();
    await pool.end();
  } catch {
    // Non-fatal — presence counts may be stale but won't block startup
  }

  const httpServer = createServer();
  httpServer.removeAllListeners("connection"); // Remove HTTP connectionListener — primary only routes raw TCP
  setupMaster(httpServer, { loadBalancingMethod: "least-connection" });
  // No setupPrimary() — Socket.IO cross-worker broadcasts now go through Redis pub/sub
  // (see worker block below). Primary's only job is sticky TCP routing.

  if (SOCKET_PATH) {
    // Remove stale socket file from a previous run
    try { unlinkSync(SOCKET_PATH); } catch {}
    httpServer.listen(SOCKET_PATH, 65535, () => {
      chmodSync(SOCKET_PATH, 0o666);
      console.log(`Server listening on unix:${SOCKET_PATH}`);
    });
  } else {
    httpServer.listen(PORT, "0.0.0.0", 65535, () => {
      console.log(`Server listening at http://0.0.0.0:${PORT}`);
    });
  }

  for (let i = 0; i < numWorkers; i++) {
    cluster.fork();
  }

  // Cache invalidations now go through Redis pub/sub (src/utils/access-cache.ts);
  // workers publish, all workers subscribe — primary is no longer in the path.
  // The legacy `socket:emit` IPC type was dead code (broadcastSocketEvent had no
  // callers), so the cluster.on("message") fan-out is gone entirely.

  let shuttingDown = false;

  cluster.on("exit", (worker) => {
    if (shuttingDown) return;
    console.log(`Worker ${worker.process.pid} died, spawning replacement`);
    cluster.fork();
  });

  const shutdownPrimary = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[primary] ${signal} received, shutting down\n`);

    // Stop accepting new connections immediately
    httpServer.close();

    // Then signal workers to drain in-flight requests
    for (const id in cluster.workers) {
      cluster.workers[id]?.process.kill("SIGTERM");
    }

    const forceTimer = setTimeout(() => {
      process.stdout.write(`[primary] Timeout waiting for workers, forcing exit\n`);
      process.exit(1);
    }, 55_000).unref();

    let remaining = Object.keys(cluster.workers!).length;
    if (remaining === 0) {
      clearTimeout(forceTimer);
      process.exit(0);
      return;
    }
    cluster.on("exit", () => {
      remaining--;
      if (remaining <= 0) {
        clearTimeout(forceTimer);
        process.exit(0);
      }
    });
  };

  process.on("SIGTERM", () => shutdownPrimary("SIGTERM"));
  process.on("SIGINT", () => shutdownPrimary("SIGINT"));
} else {
  // Register IPC listener so the primary's AggregatorRegistry can collect
  // this worker's metrics via prom-client cluster aggregation.
  const { AggregatorRegistry } = await import("prom-client");
  const { register } = await import("./plugins/metrics.js");
  new AggregatorRegistry(); // adds process.on('message') IPC handler
  AggregatorRegistry.setRegistries([register]);

  // Ensure globalThis.crypto is available (Node 18 cluster workers may lose it)
  if (typeof globalThis.crypto === "undefined") {
    const { webcrypto } = await import("node:crypto");
    (globalThis as any).crypto = webcrypto;
    process.stdout.write(`[worker] pid=${process.pid} polyfilled globalThis.crypto\n`);
  }
  const { app } = await import("./app.js");
  const { initSocket } = await import("./socket/index.js");
  const { pool } = await import("./db/index.js");
  const { getRedisPublisher } = await import("./utils/redis.js");
  const { eventLoopLagMean, eventLoopLagP99, eventLoopLagMax, gcDuration } = await import("./plugins/metrics.js");
  const { startLagProfiler } = await import("./utils/lag-profiler.js");
  startLagProfiler();

  // Cache invalidations are received via Redis subscriber set up in
  // ./utils/access-cache.js at module load. No cluster IPC handler needed.

  // Per-worker event-loop lag sampling. resolution=20ms means the histogram
  // captures iterations slower than ~20ms; finer resolution = more overhead but
  // 20ms is plenty to detect the 50-200ms GC pauses and broadcast-fanout tails
  // we're hunting. Sample → publish gauges → reset every 5s.
  const { monitorEventLoopDelay, PerformanceObserver, constants: perfConstants } = await import("node:perf_hooks");
  const elDelay = monitorEventLoopDelay({ resolution: 20 });
  elDelay.enable();

  // GC pause observer. Each entry has a numeric `kind` bitmask; map to readable
  // labels so Prometheus queries can split major vs minor (the major ones are
  // the multi-second stop-the-world pauses that block the event loop).
  const gcKindName: Record<number, string> = {
    [perfConstants.NODE_PERFORMANCE_GC_MINOR]: "minor",       // scavenge
    [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: "major",       // mark-sweep-compact
    [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental",
    [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: "weakcb",
  };
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      const kindNum = (entry as any).detail?.kind ?? (entry as any).kind;
      const kind = gcKindName[kindNum] ?? `kind_${kindNum}`;
      gcDuration.observe({ kind }, entry.duration);
    }
  });
  gcObserver.observe({ entryTypes: ["gc"] });
  setInterval(() => {
    if (elDelay.exceeds === 0 && elDelay.mean === 0) return;
    eventLoopLagMean.set(elDelay.mean / 1e6);
    eventLoopLagP99.set(elDelay.percentile(99) / 1e6);
    eventLoopLagMax.set(elDelay.max / 1e6);
    elDelay.reset();
  }, 5_000).unref();

  await app.ready();

  const io = initSocket(app);
  // Socket.IO redis-adapter: cross-worker broadcasts (every io.to(room).emit())
  // travel via Redis pub/sub instead of cluster IPC funneled through the primary.
  // The publisher is the same singleton used by access-cache.ts; the subscriber
  // is a fresh connection (the adapter takes ownership of the sub client and
  // puts it into subscribe mode for its own channels like `socket.io#/#`).
  //
  // We tried createShardedAdapter with subscriptionMode:'dynamic' (per-room
  // subscriptions via SSUBSCRIBE/SPUBLISH). At our connection churn, the
  // per-join/leave subscription bookkeeping caused Redis ops/sec to jump 31×
  // (1.1k → 34.9k) and event-loop max lag to 3.8s. The static adapter wins.
  const pubClient = getRedisPublisher();
  const subClient = pubClient.duplicate();
  io.adapter(createAdapter(pubClient, subClient));
  setupWorker(io);

  console.log(`Worker ${process.pid} ready`);

  // Only one worker runs the session cleanup to avoid redundant DB writes
  if (cluster.worker?.id === 1) {
    const { db } = await import("./db/index.js");
    const { session } = await import("./db/schema/auth-schema.js");
    const { sql } = await import("drizzle-orm");
    const runSessionCleanup = async () => {
      try {
        // Delete in 1k-row chunks with backpressure pauses to avoid WAL bursts.
        let deleted: number;
        do {
          const result = await db.execute(
            sql`DELETE FROM session WHERE ctid IN (SELECT ctid FROM session WHERE expires_at < NOW() LIMIT 1000)`
          );
          deleted = (result as any).rowCount ?? 0;
          if (deleted > 0) await new Promise(r => setTimeout(r, 250));
        } while (deleted > 0);
      } catch {}
    };
    runSessionCleanup();
    setInterval(runSessionCleanup, 60 * 60 * 1000); // hourly
  }

  const shutdown = async (signal: string) => {
    process.stdout.write(`[shutdown] Worker ${process.pid} received ${signal}\n`);
    const timer = setTimeout(() => {
      process.stdout.write(`[shutdown] Worker ${process.pid} timed out, forcing exit\n`);
      process.exit(1);
    }, 50_000).unref();
    try {
      // Stagger WebSocket disconnections to spread the reconnect burst across ~860ms per worker
      // rather than dropping all local sockets simultaneously.
      const sockets = await io.local.fetchSockets();
      const BATCH = 500;
      const DELAY = 100; // ms between batches → ~4300 sockets / 500 per batch * 100ms ≈ 860ms per worker
      for (let i = 0; i < sockets.length; i += BATCH) {
        sockets.slice(i, i + BATCH).forEach(s => s.disconnect(true));
        if (i + BATCH < sockets.length) await new Promise(r => setTimeout(r, DELAY));
      }
      io.close();
      // Drain buffered read-state updates before closing the pool
      try {
        const { flushReadStateChannelBuffer, flushReadStateConvBuffer } = await import("./routes/read-state.js");
        await Promise.all([flushReadStateChannelBuffer(), flushReadStateConvBuffer()]);
      } catch {}
      // Then close Fastify — drains in-flight HTTP requests
      await app.close();
      const { searchPgPool } = await import("./db/index.js");
      await Promise.all([pool.end(), searchPgPool.end().catch(() => {})]);
      // Close Redis connections last — they were used by both broadcast adapter and cache invalidation,
      // both of which io.close() and pool.end() already settled.
      try {
        const { closeRedis } = await import("./utils/redis.js");
        await closeRedis();
      } catch {}
    } catch {
      // best-effort
    }
    clearTimeout(timer);
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  let exiting = false;
  const fatalExit = (label: string, reason: unknown) => {
    if (exiting) return;
    exiting = true;
    process.stdout.write(`[FATAL] Worker ${process.pid} ${label}: ${String((reason as any)?.message ?? reason).slice(0, 200)}\n`);
    try { io.close(); } catch {}
    app.close().finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 3000).unref();
  };

  process.on("uncaughtException", (err) => fatalExit("uncaughtException", err));
  process.on("unhandledRejection", (reason) => fatalExit("unhandledRejection", reason));
}
