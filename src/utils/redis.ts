import { Redis } from "ioredis";

const REDIS_URL = process.env.REDIS_URL || "redis://redis:6379";

// Separate clients for pub vs sub: ioredis connections in subscribe mode
// can't be used for normal commands (publish, etc.).
let publisher: Redis | null = null;
let subscriber: Redis | null = null;

function commonOptions() {
  return {
    lazyConnect: false,
    enableOfflineQueue: true,
    retryStrategy: (times: number) => Math.min(times * 50, 2000),
    reconnectOnError: () => true,
  } as const;
}

export function getRedisPublisher(): Redis {
  if (!publisher) {
    publisher = new Redis(REDIS_URL, {
      ...commonOptions(),
      // Publishers should fail fast rather than queue forever — losing
      // a transient invalidation is preferable to back-pressuring the request path.
      maxRetriesPerRequest: 3,
    });
    publisher.on("error", (err: Error) => {
      process.stdout.write(`[redis:pub:error] ts=${Date.now()} err=${String(err.message).slice(0, 200)}\n`);
    });
  }
  return publisher;
}

export function getRedisSubscriber(): Redis {
  if (!subscriber) {
    subscriber = new Redis(REDIS_URL, {
      ...commonOptions(),
      // Subscribers must reconnect indefinitely — no per-request timeout.
      maxRetriesPerRequest: null,
    });
    subscriber.on("error", (err: Error) => {
      process.stdout.write(`[redis:sub:error] ts=${Date.now()} err=${String(err.message).slice(0, 200)}\n`);
    });
  }
  return subscriber;
}

export async function closeRedis(): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (publisher) tasks.push(publisher.quit().catch(() => {}));
  if (subscriber) tasks.push(subscriber.quit().catch(() => {}));
  await Promise.all(tasks);
  publisher = null;
  subscriber = null;
}
