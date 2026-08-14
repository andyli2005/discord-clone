import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { register, collectDefaultMetrics, Histogram, Counter, Gauge } from "prom-client";

export { register };

collectDefaultMetrics({ register });

export const httpRequestDuration = new Histogram({
  name: "http_request_duration_ms",
  help: "HTTP request duration in milliseconds",
  labelNames: ["method", "route", "status"],
  buckets: [5, 10, 25, 50, 100, 200, 500, 1000, 2000, 5000],
  registers: [register],
});

export const wsConnectDuration = new Histogram({
  name: "ws_connect_duration_ms",
  help: "WebSocket on-connect handler duration in milliseconds",
  buckets: [10, 25, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000],
  registers: [register],
});

export const wsConnectQueueDepth = new Gauge({
  name: "ws_connect_queue_depth",
  help: "Number of socket connections currently waiting for the room-fetch semaphore",
  registers: [register],
});

export const pgPoolWaiting = new Gauge({
  name: "pg_pool_waiting",
  help: "Postgres pool connections currently waiting for a free slot",
  registers: [register],
});

export const pgPoolIdle = new Gauge({
  name: "pg_pool_idle",
  help: "Postgres pool idle connections",
  registers: [register],
});

export const pgPoolTotal = new Gauge({
  name: "pg_pool_total",
  help: "Postgres pool total connections",
  registers: [register],
});

export const sendMessageStageDuration = new Histogram({
  name: "send_message_stage_duration_ms",
  help: "Duration of each stage in the sendMessage hot path",
  labelNames: ["stage"],
  buckets: [1, 5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000, 10000, 15000],
  registers: [register],
});

// Per-stage timing for the WS connect handler. wsConnectDuration measures the
// total handler time; this breaks it down so we can see whether room-fetch,
// backfill, addConnection, etc. is the bottleneck during spike windows.
export const wsConnectStageDuration = new Histogram({
  name: "ws_connect_stage_duration_ms",
  help: "Duration of each stage in the WS on-connect handler",
  labelNames: ["stage"],
  buckets: [1, 5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000, 10000],
  registers: [register],
});

// Concurrent in-flight reconnects per worker. If a worker is processing many
// reconnects at once, individual handler times stay fast but cumulative
// event-loop time blocks for seconds. Tests the "burst of N concurrent
// reconnects on one sticky worker" hypothesis.
export const wsConnectInFlight = new Gauge({
  name: "ws_connect_in_flight",
  help: "Number of WS on-connect handlers currently running on this worker",
  registers: [register],
});

export const socketEmitTotal = new Counter({
  name: "socket_emit_total",
  help: "Total Socket.IO emits by event and target type",
  labelNames: ["event", "target_type"],
  registers: [register],
});

// Event-loop lag, sampled per worker via monitorEventLoopDelay (perf_hooks).
// Reported as gauges of mean / p99 / max over a 5s window, then reset.
// `aggregator` overrides prom-client's cluster-aggregation default of "sum",
// which produces nonsense for distribution stats (24× per-worker p99 != cluster
// p99). Use "average" for mean/p99 (≈ cluster average) and "max" for the worst
// worker's max (the value most useful for diagnosing tail latency).
export const eventLoopLagMean = new Gauge({
  name: "event_loop_lag_ms_mean",
  help: "Mean event-loop iteration delay over last 5s window (ms)",
  aggregator: "average",
  registers: [register],
});
export const eventLoopLagP99 = new Gauge({
  name: "event_loop_lag_ms_p99",
  help: "p99 event-loop iteration delay over last 5s window (ms)",
  aggregator: "average",
  registers: [register],
});
export const eventLoopLagMax = new Gauge({
  name: "event_loop_lag_ms_max",
  help: "Max event-loop iteration delay over last 5s window (ms)",
  aggregator: "max",
  registers: [register],
});

// DB query duration, labelled by operation. Currently only `op=message-insert`,
// but the label leaves room for adding more hot-path queries (e.g., session-insert,
// user-lookup) without changing the metric name.
export const dbQueryDuration = new Histogram({
  name: "db_query_duration_ms",
  help: "Postgres query duration on the request hot path (ms)",
  labelNames: ["op"],
  buckets: [1, 5, 10, 25, 50, 100, 200, 500, 1000, 2500, 5000],
  registers: [register],
});

// GC pause duration, labelled by kind (minor=scavenge, major=mark-sweep-compact,
// incremental=incremental marking, weakcb=weak-callback finalization). Sampled
// per worker via PerformanceObserver. p99 of `kind=major` is the diagnostic for
// "is GC the cause of multi-second event-loop blocks?"
export const gcDuration = new Histogram({
  name: "gc_duration_ms",
  help: "Garbage collection pause duration by kind (ms)",
  labelNames: ["kind"],
  buckets: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [register],
});

export const metricsPlugin = fp(async function metricsPlugin(app: FastifyInstance) {
  app.get("/metrics", { config: { rawBody: false } }, async (_request, reply) => {
    reply.header("Content-Type", register.contentType);
    return reply.send(await register.metrics());
  });
});
