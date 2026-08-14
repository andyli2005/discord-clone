# Testing

The project has three layers of testing: **integration tests** (vitest), a **synthetic load harness** (`scripts/loadtest.ts`), and **Artillery-based load scenarios** (`load-test/`).

---

## Integration tests (vitest)

Located in `tests/`. There are eight test files, each covering one resource family:

| File | What it covers |
|---|---|
| `1-auth.test.ts` | Sign-up, sign-in (email + username), session lookup, account-link flows |
| `2-profile-presence.test.ts` | Profile read/update, avatar upload, presence (online/idle/away), away message |
| `3-communities.test.ts` | Community CRUD, join, leave, member roles, search by name |
| `4-channels.test.ts` | Channel CRUD, public vs private, join, member listing |
| `5-conversations.test.ts` | DM creation, group conversations, invite, leave, rename |
| `6-messages.test.ts` | Send/edit/delete to channels and conversations, attachments, multipart upload |
| `7-search.test.ts` | Full-text search across communities and conversations, filtering, edge cases |
| `8-read-state.test.ts` | Mark-as-read, unread counts, read receipts |

Tests use `app.inject(...)` from Fastify (in-process HTTP) rather than spawning the server, which makes them fast.

### Running

```bash
pnpm test
```

This runs (in order, all in one command):
1. `docker compose up db -d --wait` — boots the Postgres container if not already running
2. Drops and recreates the `cse356_discord_test` database (clean state per run)
3. `drizzle-kit push --force` — applies the current schema
4. `vitest run` against the test database

The test DB is separate from the dev DB (`cse356_discord`), so running tests does not touch development data.

### Adding tests

Use `tests/helpers.ts` — it exports `createTestUser`, `signIn`, `extractCookies`, etc. Test files are numbered to control execution order (some tests build on resources created in earlier tests in the same file).

---

## Synthetic load harness (`scripts/loadtest.ts`)

A purpose-built TypeScript harness that simulates concurrent users hitting both the HTTP and Socket.IO surfaces. Runs against any deployed instance.

```bash
pnpm tsx scripts/loadtest.ts \
  --url https://jada.cse356.compas.cs.stonybrook.edu/ \
  --users 50 \
  --duration 120 \
  --ramp 20 \
  --scenario mixed
```

| Flag | Default | Notes |
|---|---|---|
| `--url` | production URL | Target base URL |
| `--users` | 20 | Concurrent simulated users |
| `--duration` | 60 (s) | How long to run the test |
| `--ramp` | 10 (s) | Ramp-up window before hitting full load |
| `--scenario` | `mixed` | `mixed` / `read-heavy` / `write-heavy` / `ws-only` |

Each simulated user signs up, joins or creates a community, opens a Socket.IO connection, and then issues requests according to the scenario. The harness reports per-second throughput, p50/p95/p99 latency, and error counts.

This is the right tool for ad-hoc reproduction of latency issues against the real server.

---

## Artillery scenarios (`load-test/`)

For more rigorous, repeatable load profiles, the `load-test/` directory contains an Artillery setup with three baseline scenarios:

| Scenario | File | Purpose |
|---|---|---|
| Smoke | `artillery.smoke.yml` | Quick sanity check — small constant load |
| Stress | `artillery.stress.yml` | Ramping load to find the breaking point |
| Soak | `artillery.soak.yml` | Sustained load over a long window to expose memory leaks / cumulative failures |

### Setup

```bash
export TARGET_URL=http://localhost:8080    # or your test instance
pnpm load:seed                              # seeds users + communities, writes load-test/data/users.csv
```

`pnpm load:seed` is idempotent — re-running it tops up to the requested user count without breaking existing test users. Defaults to 200 users / 5 communities / 2 channels per community. Flags exist for larger fleets:

```bash
pnpm load:seed --users=1500 --communities=15 --channels-per-community=3
```

For production targets, `--allow-prod` is required as a safety guard.

### Running

```bash
pnpm load:smoke    # ~5 minutes, gentle
pnpm load:stress   # ~15 minutes, ramping
pnpm load:soak     # ~1 hour, sustained
```

Each run writes a JSON report to `load-test/reports/<scenario>-<timestamp>.json`.

### Reporting

```bash
pnpm load:report   # opens an HTML report from the most recent run
pnpm load:chart    # custom comparison chart across runs
```

---

## CI

GitHub Actions runs `pnpm build` + `pnpm test` on every push to `main` and every pull request (`.github/workflows/ci-cd.yml`).

## What's NOT tested

- **End-to-end browser tests** (Playwright/Cypress). Browser-level testing was deprioritized in favor of load testing, which better reflects the actual failure modes observed in production.
