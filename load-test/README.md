# Load Test

Artillery-based load test suite targeting the socket.io server on the `main` branch. Four scenarios exercise message delivery latency, presence events, search, and general REST reads.

## Setup

```bash
pnpm install   # installs artillery + socket.io-client
```

Set `TARGET_URL` before running any command:

```bash
export TARGET_URL=http://130.245.136.207   # production LB
# or
export TARGET_URL=http://localhost:8080    # local dev
```

## Seeding

The seed script creates users, communities, and channels, then writes credentials to `load-test/data/users.csv`. Re-running is idempotent.

```bash
pnpm load:seed                    # 200 users, 5 communities, 2 channels each
pnpm load:seed --users=1500 --communities=15 --channels-per-community=3
pnpm load:seed --allow-prod       # required for production targets
```

Flags:

| Flag | Default | Description |
|---|---|---|
| `--users=N` | 200 | Total virtual users |
| `--communities=N` | 5 | Number of communities |
| `--channels-per-community=N` | 2 | Channels per community |
| `--concurrency=N` | 10 | Parallel sign-up requests |
| `--target=URL` | `$TARGET_URL` | Override target URL |
| `--allow-prod` | — | Required when target contains `cse356` or `130.245` |

> If you see 429 errors during seeding, drop to `--concurrency=5` (Better Auth rate limiter).

## Running tests

```bash
pnpm load:smoke   --output reports/smoke.json    # ~90s pre-flight
pnpm load:stress  --output reports/stress.json   # ~5m find the cliff
pnpm load:soak    --output reports/soak.json     # ~35m long-run stability
```

### Sizing the CSV for stress

At 50 VU/s and a ~40s avg messaging scenario, ~2000 sockets are live concurrently. The server allows 10 sockets per user per worker. With 200 seeded users you're at the limit — seed more before running stress:

```bash
pnpm load:seed --users=1500 --communities=15 --channels-per-community=3 --allow-prod
```

Rule of thumb: `--users` ≥ `arrivalRate × avg_scenario_sec / 8`.

## Reports

After a run, print a summary to stdout:

```bash
pnpm load:report reports/smoke.json
```

Generate a self-contained HTML chart:

```bash
pnpm load:chart reports/smoke.json             # writes reports/smoke.html
pnpm load:chart reports/smoke.json out.html    # custom output path
```

Open the `.html` in a browser — no server needed.

## Scenario weights

| Scenario | Weight | Engine | What it does |
|---|---|---|---|
| messaging | 60% | http | Sign in, open socket, await `ready`, POST 5 messages, measure `message:create` delivery latency |
| presence | 15% | http | Sign in, open socket, await `ready`, emit `presence:active`/`idle` ×3 |
| search | 15% | http | Sign in, GET `/api/search` twice per loop ×3 |
| crud | 10% | http | Sign in, read communities/channels/messages/unread/profile |

## Key metrics

| Metric | Meaning |
|---|---|
| `ws.message.delivery_ms` | Time from HTTP POST to matching `message:create` socket event |
| `errors.delivery_timeout` | Message not received within 15s |
| `messages.sent` | Successful HTTP POSTs |
| `errors.signin_*` / `errors.no_session_cookie` | Auth failures |
| `errors.ws_ready_timeout` | Socket connected but `ready` event never arrived (10s timeout) |
| `errors.ws_connect_failed` | socket.io `connect_error` |
| `plugins.metrics-by-endpoint.response_time./api/search*` | Per-endpoint search latency |

## CI thresholds

Uncomment and tune the `ensure` block in the YAML files:

```yaml
ensure:
  thresholds:
    - http.response_time.p95: 500
    - ws.message.delivery_ms.p95: 2000
  conditions:
    - expression: vusers.failed == 0
```

## Requirements

- `TARGET_URL` must be the socket.io server (or its load balancer).
- The `Origin` header sent by the processor must match `BETTER_AUTH_URL` on the server (CORS with credentials). Both are set to `TARGET_URL` automatically.
- The server must be configured with `transports: ["websocket"]` — HTTP long-polling is disabled.
- **Cross-container delivery**: the server uses `@socket.io/cluster-adapter` (single-container multi-worker broadcast). In a multi-container LB deploy, `message:create` events may not reach a socket on a different container, surfacing as `errors.delivery_timeout`. Wiring `@socket.io/postgres-adapter` on the server would fix this.
