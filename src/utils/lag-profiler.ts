// Lag-triggered V8 CPU profiler.
//
// Background: monitorEventLoopDelay tells us WHEN the loop blocks; perf top on
// the worker tells us roughly WHAT is busy, but only at sub-second resolution
// AVERAGED over the spike window. To actually capture what's running during a
// 4-5 second main-thread block, we use V8's inspector Profiler programmatically:
// when a worker observes max event-loop iteration delay > THRESHOLD_MS in a
// sampling window, it starts a CPU profile, runs it for PROFILE_DURATION_MS,
// and writes the resulting .cpuprofile to /var/log/burst-profile/ for offline
// analysis (open in Chrome DevTools → Performance → Load profile).
//
// Cooldown prevents back-to-back captures of the same spike. Output dir must
// be a host-mounted volume so files survive container teardown.

import { Session } from "node:inspector/promises";
import { writeFile, mkdir } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import path from "node:path";

const OUT_DIR = process.env.LAG_PROFILE_DIR || "/var/log/burst-profile";
// 100ms sampling so we detect a spike's onset within ~100ms of the loop unblocking.
// (We can't sample DURING a sync block — the interval timer can't fire — but
// the next firing comes within 100ms, which is much closer to the spike's tail.)
// With spikes clustering 30s apart, a 5s cooldown lets us capture consecutive
// spikes in the same burst rather than missing them inside a long cooldown.
const SAMPLE_INTERVAL_MS = 100;
// Lowered 1000→250ms: the broadcastBulkFromRows fix capped catastrophic spikes,
// but a sustained 200-400ms lag floor on the worst worker still pushes recipient
// delivery p95 into the 1.5-2s range. We need profiles of what's keeping the
// loop busy at this lower band.
const TRIGGER_THRESHOLD_MS = 250;
const PROFILE_DURATION_MS = 10_000;
const COOLDOWN_MS = 5_000;

export function startLagProfiler(): void {
  // Disabled by default — when running, the inspector adds ~3-5% CPU overhead
  // per worker and clutters profiles with its own `post` calls. Enable with
  // LAG_PROFILER=1 only when actively diagnosing a tail-latency issue.
  if (process.env.LAG_PROFILER !== "1") return;

  // Best-effort dir create; if it fails (no mount) we'll fall back to logging.
  mkdir(OUT_DIR, { recursive: true }).catch(() => {});

  const elDelay = monitorEventLoopDelay({ resolution: 20 });
  elDelay.enable();

  let session: Session | null = null;
  let profilingUntil = 0;
  let lastTrigger = 0;

  const tryStart = async (observedMaxMs: number) => {
    const now = Date.now();
    if (now - lastTrigger < COOLDOWN_MS) return;
    lastTrigger = now;
    try {
      const sess = new Session();
      sess.connect();
      await sess.post("Profiler.enable");
      // 100us sampling — finer than default, useful for short blocks
      await sess.post("Profiler.setSamplingInterval", { interval: 100 });
      await sess.post("Profiler.start");
      session = sess;
      profilingUntil = now + PROFILE_DURATION_MS;
      process.stdout.write(`[lag-profiler:start] pid=${process.pid} max=${observedMaxMs.toFixed(0)}ms duration=${PROFILE_DURATION_MS}ms\n`);
    } catch (err) {
      process.stdout.write(`[lag-profiler:start-error] pid=${process.pid} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    }
  };

  const stopIfDue = async () => {
    if (!session) return;
    if (Date.now() < profilingUntil) return;
    const sess = session;
    session = null;
    try {
      const result: any = await sess.post("Profiler.stop");
      const profile = result?.profile;
      await sess.post("Profiler.disable");
      sess.disconnect();
      if (!profile) {
        process.stdout.write(`[lag-profiler:stop-error] pid=${process.pid} no profile\n`);
        return;
      }
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const filePath = path.join(OUT_DIR, `cpuprofile-pid${process.pid}-${ts}.cpuprofile`);
      await writeFile(filePath, JSON.stringify(profile));
      process.stdout.write(`[lag-profiler:saved] pid=${process.pid} path=${filePath}\n`);
    } catch (err) {
      process.stdout.write(`[lag-profiler:stop-error] pid=${process.pid} err=${String((err as any)?.message ?? err).slice(0, 200)}\n`);
    }
  };

  setInterval(() => {
    const maxNs = elDelay.max;
    elDelay.reset();
    const maxMs = maxNs / 1e6;
    // Always try to stop if duration elapsed
    void stopIfDue();
    // Trigger if threshold breached and not already profiling
    if (!session && maxMs >= TRIGGER_THRESHOLD_MS) {
      void tryStart(maxMs);
    }
  }, SAMPLE_INTERVAL_MS).unref();

  process.stdout.write(`[lag-profiler:enabled] pid=${process.pid} threshold=${TRIGGER_THRESHOLD_MS}ms duration=${PROFILE_DURATION_MS}ms cooldown=${COOLDOWN_MS}ms\n`);
}
