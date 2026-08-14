# Jada Real-Time Messaging Service

Jada is a real-time, multi-user messaging service inspired by Discord. It supports communities, public and private channels, direct and group conversations, presence, full-text message search, attachments, read receipts, and reconnect-time message delivery.

Jada was developed by a four-person team as a semester project for Stony Brook University's CSE 356 Cloud Computing course. This repository is a portfolio snapshot of the completed team project. The application and architecture represent the team's collective work.

## My Contributions

My work focused on authentication, Redis prototypes, monitoring, and performance investigation. This included:

- Completing the initial BetterAuth integration with username registration and the required OAuth providers.
- Prototyping Redis session storage, database caching, cross-worker Socket.IO broadcasts, cache invalidation, and presence synchronization.
- Adding logging for slow requests and server errors, configuring Grafana dashboards, and helping monitor application behavior through Prometheus metrics.
- Reducing database connection usage and investigating message latency while contributing research and ideas to the team's scaling architecture.

## Architecture

The deployed system ran on a single cloud VM and combined the following components:

- **Node.js, Fastify, and Socket.IO:** REST endpoints and real-time message delivery across a clustered application server.
- **PostgreSQL and Drizzle ORM:** Persistent storage for accounts, sessions, communities, conversations, messages, attachments, read state, and presence.
- **Redis:** Pub/sub for cross-worker Socket.IO events and invalidation of per-worker access caches.
- **Nginx:** HTTPS termination, route-level rate limiting, upload delivery, and reverse proxying through Unix sockets.
- **Docker Compose:** Application, PostgreSQL, Redis, and observability services.
- **Prometheus, Grafana, Loki, and Alloy:** Application metrics, dashboards, and centralized logs.

![System architecture](design.png)

## Features

- Account registration, local authentication, OAuth/OIDC, and session management
- Communities with public and private channels
- Direct and group conversations
- Real-time messages, presence updates, read receipts, and typing activity
- Attachment and avatar uploads
- PostgreSQL full-text message search using a functional GIN index
- Reconnect-time backfill for messages missed while a user was disconnected
- Per-route rate limiting and access-control checks

## Scaling and Reliability

The team load-tested and tuned the service for thousands of simultaneous connections. The final design used clustered Node.js workers with sticky Socket.IO routing and Redis pub/sub for cross-worker broadcasts. Hot authorization data was cached in each worker and invalidated across workers through Redis.

The project also included PostgreSQL connection-pool and memory tuning, reconnect throttling, chunked message backfill, Nginx keepalive tuning, container restart policies, and blue-green deployment scripts. See [Scaling and Performance](docs/SCALING.md) for the detailed investigation, measurements, tradeoffs, and remaining limitations.

## Local Setup

### Prerequisites

- Node.js 22
- pnpm 10
- Docker and Docker Compose

### Run the application

```bash
pnpm install
cp .env.example .env
pnpm db:push
pnpm dev
```

After filling in the required environment variables, the development server runs at `http://localhost:8080`.

Important variables are documented in `.env.example` and include the PostgreSQL connection string, BetterAuth secret and callback URL, database credentials, and optional OAuth provider credentials.

## Testing

```bash
pnpm test
pnpm load:smoke
pnpm load:stress
pnpm load:soak
```

The repository includes Vitest integration tests for authentication, profiles, communities, channels, conversations, messages, search, and read state, along with Artillery scenarios and a custom load-testing harness. See [Testing](docs/TESTING.md) for details.

## Documentation

- [API Reference](docs/API.md)
- [Project Specification](docs/PROJECT_SPECS.md)
- [Scaling and Performance](docs/SCALING.md)
- [Testing](docs/TESTING.md)

## Project Structure

```text
src/          Application source, routes, database schema, sockets, and services
public/       Browser client and static assets
tests/        Vitest integration tests
load-test/    Artillery scenarios and load-testing utilities
infra/        Nginx, PostgreSQL, Redis, Prometheus, and firewall configuration
scripts/      Setup, deployment, monitoring, backup, and load-test scripts
docs/         API, assignment, scaling, and testing documentation
```

## Limitations

- The deployment uses one VM and PostgreSQL instance, creating a single failure domain.
- Reconnect backfill is capped at 500 messages per user.
- Uploaded files are stored on the VM rather than external object storage.
- The Redis adapter greatly reduces, but does not completely eliminate, a narrow reconnect-time delivery race.

