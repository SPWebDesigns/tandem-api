# Tandem API

[![CI](https://github.com/SPWebDesigns/tandem-api/actions/workflows/ci.yml/badge.svg)](https://github.com/SPWebDesigns/tandem-api/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-22-5fa04e?logo=nodedotjs&logoColor=white)
![Fastify](https://img.shields.io/badge/Fastify-5-000?logo=fastify)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6?logo=typescript&logoColor=white)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

**A multi-tenant task management backend (the API behind a Trello or Linear-style SaaS), built with Node.js, Fastify and PostgreSQL.**

Teams sign up, create organizations, invite members with roles, and manage projects and tasks. Changes stream to connected clients over WebSockets, and notifications are delivered by a durable background job queue.

![API reference](docs/api-reference.png)

## Features

- **Authentication:** short-lived JWT access tokens plus **rotating refresh tokens with reuse detection**. If a stolen token is replayed, the whole session family is revoked. Passwords are hashed with scrypt, logins take constant time against user enumeration, and credential endpoints are rate-limited.
- **Multi-tenancy:** organizations with `owner`, `admin` and `member` roles. Every query is scoped by `org_id`, and other tenants' resources return **404, not 403**, so nothing leaks about whether they exist.
- **Projects and tasks:** status, priority, assignee and due date, plus a per-task **activity log** with field-level diffs. Lists use **keyset (cursor) pagination**, so pages stay stable while new tasks are inserted.
- **Background jobs:** a Postgres-backed queue (`FOR UPDATE SKIP LOCKED`) with retries, exponential backoff, a dead-letter state, deduplication keys and scheduled jobs. Jobs are enqueued in the **same transaction** as the change that triggers them, so no event is lost and no ghost job is created. Workers scale horizontally.
- **Realtime:** a WebSocket stream per organization (`task.created`, `task.updated`, `task.deleted`). Auth and membership are checked on the HTTP upgrade, and a heartbeat cleans up dead connections.
- **API docs:** OpenAPI 3 is generated from the same Zod schemas that validate requests and serialize responses. An interactive reference is served at `/docs`.
- **Operations:** environment validated at boot, structured logging (pino), health check, graceful shutdown, Docker image and a Compose setup with separate API and worker replicas.

## Architecture

```mermaid
flowchart LR
  Client -- REST --> API[Fastify API]
  Client <-- WebSocket --> API
  API -- "tx: write + enqueue" --> PG[(PostgreSQL)]
  API -- publish --> Bus[Event bus]
  Bus --> API
  W1[Worker] -- "SKIP LOCKED" --> PG
  W2[Worker] -- "SKIP LOCKED" --> PG
  W1 --> Out[Notifications outbox]
```

### Key decisions

| Decision | Why |
| --- | --- |
| **Postgres as the job queue** | No Redis to run. Enqueueing inside the business transaction gives exactly-once *creation*, and `SKIP LOCKED` lets any number of workers share the table safely. A test runs 3 competing workers to prove no job runs twice. |
| **Refresh-token families** | Refresh tokens are opaque and stored only as SHA-256 hashes. Each rotation revokes the previous token, and a replayed token revokes the whole family (following the OAuth 2.0 Security BCP). |
| **404 for foreign tenants** | Membership is checked in one `requireOrg(role)` guard. Answering 404 instead of 403 hides which organizations and resources exist. |
| **Denormalized `org_id` on tasks** | Every tenant-scoped query filters on an indexed column directly, with no join chains that could forget a scope. |
| **Zod end to end** | One schema handles validation, TypeScript types, response serialization (no accidental field leaks) and OpenAPI docs. |
| **Event bus interface** | WebSockets depend only on `publish` and `subscribe`. Today it runs in-process; it can be swapped for Postgres `LISTEN/NOTIFY` or Redis when running several API instances. |
| **PGlite for dev and tests** | An embedded Postgres in WASM with the same migrations. Tests get a fresh real database per file, with no mocks. CI also runs the suite against PostgreSQL 16 and 18. |

## Getting started

Requires Node.js 22.12+.

```bash
npm install
cp .env.example .env
npm run dev                 # http://localhost:3000, API docs at /docs
```

A quick tour with `curl`:

```bash
TOKEN=$(curl -s localhost:3000/auth/register -H 'content-type: application/json' \
  -d '{"email":"ana@example.com","password":"correct-horse-battery","name":"Ana"}' | jq -r .accessToken)
ORG=$(curl -s localhost:3000/orgs -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Acme"}' | jq -r .id)
PROJECT=$(curl -s localhost:3000/orgs/$ORG/projects -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"name":"Launch"}' | jq -r .id)

# In another terminal: npx wscat -c "ws://localhost:3000/orgs/$ORG/stream?token=$TOKEN"
curl -s localhost:3000/orgs/$ORG/projects/$PROJECT/tasks -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"title":"Ship it","priority":"high"}'
```

### With Docker (PostgreSQL, API and 2 workers)

```bash
docker compose up --build
```

## API overview

| Area | Endpoints |
| --- | --- |
| Auth | `POST /auth/register` · `POST /auth/login` · `POST /auth/refresh` · `POST /auth/logout` · `GET /auth/me` |
| Organizations | `POST /orgs` · `GET /orgs` · `GET /orgs/:orgId/members` · `POST /orgs/:orgId/members` |
| Projects | `GET/POST /orgs/:orgId/projects` · `DELETE /orgs/:orgId/projects/:projectId` |
| Tasks | `GET/POST /orgs/:orgId/projects/:projectId/tasks` · `PATCH/DELETE /orgs/:orgId/tasks/:taskId` · `GET /orgs/:orgId/tasks/:taskId/activity` |
| Realtime | `WS /orgs/:orgId/stream?token=…` |

## Testing

All tests are integration tests against a real Postgres engine, using HTTP injection and in-process WebSockets.

| Suite | Covers |
| --- | --- |
| `auth` | Register and login, email normalization, enumeration-safe errors, validation, refresh rotation, **reuse detection**, logout |
| `tenancy` | Owner bootstrap, cross-tenant isolation (including access through another org the attacker owns), the role hierarchy |
| `tasks` | CRUD, activity diffs, assignee validation, cursor pagination, transactional job enqueueing and notification delivery |
| `queue` | Scheduling, retry with backoff, dead-lettering, dedupe keys, **competing workers never double-process** |
| `realtime` | Events reach members of the org only, and the upgrade is rejected without a token or membership |

```bash
npm test
npm run test:cov
```

## Project structure

```
src/
├── app.ts            app factory (plugins, error handling, docs, routes)
├── main.ts           API process (optionally runs the worker too)
├── worker.ts         standalone worker process
├── config.ts         validated environment
├── db/               Drizzle schema + connection (Postgres / PGlite)
├── plugins/auth.ts   JWT + tenant/role guard
├── routes/           auth, orgs, tasks, stream (WebSocket)
├── jobs/             queue + job handlers
└── lib/              crypto, errors, event bus
test/                 integration test suites
```

## License

MIT
