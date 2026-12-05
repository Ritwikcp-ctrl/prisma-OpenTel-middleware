# Prisma 8 OpenTelemetry Middleware — Implementation Report & Architecture Guide

This document describes everything built for `@ritwikcp-ctrl/prisma-otel-middleware`, how each component was designed and verified against Prisma 8's actual runtime, which ground-truth references were used, and why each architectural decision was made.

---

## 1. What Was Built

A complete, strict TypeScript npm package at `prisma-otel-middleware/` implementing a production-ready OpenTelemetry tracing middleware for Prisma 8:

```text
MiddlewarePrisma/
├── IMPLEMENTATION_GUIDE.md
└── prisma-otel-middleware/
    ├── package.json
    ├── tsconfig.json
    ├── README.md
    ├── src/
    │   ├── index.ts          # Public exports: createOtelMiddleware and TypeScript types
    │   ├── types.ts          # OtelMiddlewareOptions, FamilyId, DbSystem, OtelMiddleware
    │   ├── registry.ts       # Leak-safe SpanRegistry (Map + WeakMap parent lookup)
    │   ├── spans.ts          # Span naming, attributes, db.system resolution, status mapping
    │   └── middleware.ts     # CrossFamilyMiddleware factory implementation
    └── test/
        ├── sqlite.integration.test.ts    # SQLite integration suite (8 tests)
        └── postgres.integration.test.ts  # PostgreSQL/PGlite integration suite (6 tests)
```

### Verification Results
- `npm run build` (`tsc -p tsconfig.json` with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`): **passed with 0 errors**.
- Strict typecheck of both integration test suites (`tsc --noEmit --strict`): **passed with 0 errors**.
- Integration test run (`vitest run` on Node.js v24.13.0): **14 / 14 tests passed** (8 SQLite tests + 6 PostgreSQL/PGlite tests).

---

## 2. How It Was Done

### 2.1 Verifying Prisma 8 Ground-Truth SPI Before Coding
Rather than guessing types or signatures from memory, the Prisma 8 packages (`@prisma/orm-framework@8.0.0-rc.28`, `@prisma/orm-sqlite@8.0.0-rc.28`, `@prisma/orm-postgres@8.0.0-rc.28`) and OpenTelemetry packages (`@opentelemetry/api@1.9.0`, `@opentelemetry/sdk-trace-base@2.12.1`) were installed and inspected directly:
- Checked `CrossFamilyMiddleware`, `Activity`, `ActivityContext`, `ActivityEndedResult`, and `ActivityFinalizedResult` in `@prisma/orm-framework/dist/components__runtime.d.mts` and `runtime-BpKLAAKH.d.mts`.
- Inspected the runtime activity execution engine in `@prisma/orm-framework/dist/runtime-BlY0wJT6.mjs` to observe exact runtime fields passed to `activityStarted`, `activityEnded`, and `activityFinalized`.
- Inspected `@prisma/orm-sqlite/skills/prisma-8/references/runtime.md`, `queries.md`, and `contract.md` for official Prisma 8 middleware composition, ORM terminals, and contract authoring patterns.
- Inspected `@opentelemetry/sdk-trace/build/src/Span.js`, `TracerProvider.d.ts`, and `ReadableSpan.d.ts` for v2 SDK behavior (`BasicTracerProvider({ spanProcessors })`, `parentSpanContext`, and `recordException` input handling).

### 2.2 Middleware Contract (`src/types.ts` & `src/middleware.ts`)
- Implemented `createOtelMiddleware(options?)` returning a plain object typed as `OtelCrossFamilyMiddleware` (which extends `CrossFamilyMiddleware` from `@prisma/orm-framework/components/runtime`).
- **Database-agnostic by default:** `CrossFamilyMiddleware` restricts `familyId?: undefined` and `targetId?: undefined`. When `options.familyId` is omitted, the returned object omits the `familyId` property completely so it attaches to SQLite, PostgreSQL, MySQL, MariaDB, and MongoDB runtimes without error.
- **Opt-in family enforcement:** `FamilyId = 'sql' | 'mongo'` is supported via `options.familyId`. When provided, `familyId` is attached to the middleware object so Prisma's `checkMiddlewareCompatibility` enforces family matching and throws `RUNTIME.MIDDLEWARE_FAMILY_MISMATCH` on mismatch.
- **No base classes or patching:** Pure plain object with `name` (default `'opentelemetry-tracing'`), the three lifecycle hooks (`activityStarted`, `activityEnded`, `activityFinalized`), and test-only `registrySize()`.

### 2.3 Leak-Safe Registry & Parent Nesting (`src/registry.ts`)
Inspecting Prisma 8's `runtime-BlY0wJT6.mjs` revealed an essential runtime detail:
- `ActivityContext.parent` (`ctx.parent`) is a reference to the parent's `ActivityContext` object, **not** an object carrying `.activity.id`.
- To maintain `Map<string, SpanEntry>` keyed by `activity.id` **and** resolve parent spans from `ctx.parent`, `SpanRegistry` pairs:
  1. `entries: Map<string, SpanEntry>` keyed by `activity.id` — provides exact `registrySize()` reporting and `take(activityId)` retrieval-plus-deletion.
  2. `contextIds: WeakMap<ActivityContext, string>` — maps each `ActivityContext` to its `activity.id` without polluting `ctx.state(...)` and without ever retaining `ActivityContext` references after GC.
- `resolveParentContext(ctx.parent)` walks up `cursor = cursor.parent` until it finds the nearest traced ancestor in `entries`. If `shouldTrace` skips an intermediate `orm-call` inside a `transaction`, child `statement` spans still nest accurately beneath the enclosing `transaction` span.

### 2.4 Span Naming, Attributes, PII Safety, and Status (`src/spans.ts`)
- **Tracer scoping:** Resolves tracer via `(options?.tracerProvider ?? trace).getTracer(`${serviceName}-otel-middleware`, PACKAGE_VERSION)`. Resolving via a getter in `activityStarted` guarantees that registering a global `TracerProvider` after `db.ts` module load still routes spans to the active provider.
- **Span naming:** `${serviceName}.${activity.kind}` (default `serviceName = 'prisma'`), producing `prisma.transaction`, `prisma.orm-call`, `prisma.statement`, and `prisma.<client-kind>`.
- **Attributes & PII protection:**
  - Attaches `prisma.activity.kind`, `prisma.activity.id`, and `db.system` (resolved from `options.dbSystem`, `ctx.contract.target`, `activity.plan.meta.target`, or `ctx.contract.targetFamily`, mapped to OpenTelemetry semantic conventions: `'postgres'` -> `'postgresql'`, `'sqlite'` -> `'sqlite'`, `'mongo'` -> `'mongodb'`).
  - For `statement` activities, attaches `prisma.statement.returns` and attaches `db.statement` **only** if a pre-lowered SQL template string (`activity.plan.sql`) already exists on the activity. Parameter values (`params` / `values`) are never read, and AST query plans are never reconstructed into SQL.
  - Applies `customAttributes(activity, ctx)` before overlaying base `prisma.*` and `db.*` attributes so required semantic attributes cannot be accidentally clobbered.
- **Outcome & status mapping (`activityEnded`):**
  - Atomically removes the span via `registry.take(activity.id)` before updating attributes and ending the span.
  - Records `prisma.activity.outcome`, and conditionally records `prisma.activity.latency_ms` (`result.latencyMs`), `prisma.activity.row_count` (`result.rowCount`), `prisma.activity.affected_rows` (`result.stats?.affectedRows`), and `prisma.activity.source` (`result.source`) when present on that activity kind's result object.
  - `outcome === 'failed'`: records exception via `span.recordException(...)` when an `error` payload is present on `result` (avoiding OpenTelemetry SDK warnings when Prisma 8 omits `error` on `ActivityEndedResult`), and sets `SpanStatusCode.ERROR`.
  - `outcome === 'stopped'`: sets `prisma.activity.stopped = true` and leaves span status `UNSET`.
  - `outcome === 'succeeded'`: sets `SpanStatusCode.OK`.
- **Defensive finalization (`activityFinalized`):**
  - Calls `registry.take(activity.id)`. In normal execution this is `undefined` (a fast no-op). If `activityEnded` never fired (e.g., abrupt cancellation), it sets `prisma.activity.finalized_outcome` (`'committed' | 'rolled-back' | 'unknown'`), deletes the entry, and calls `span.end()`.

### 2.5 Per-Database Integration Tests (`test/*.integration.test.ts`)
Per the Prisma 8 observability scorecard rule, SQLite and PostgreSQL are tested independently against real runtimes:
1. **`test/sqlite.integration.test.ts`** (`@prisma/orm-sqlite/runtime` on Node.js `node:sqlite`):
   - Uses `path: ':memory:'` for standard query, error, streaming-stop, sampling, `useActiveParentForRoot`, `familyId` mismatch, and leak-zero tests.
   - Uses a shared-cache in-memory SQLite URI (`file:...?mode=memory&cache=shared`) for the transaction test because `@prisma/orm-target-sqlite`'s `acquireConnection()` opens a new `DatabaseSync(path)` per transaction (a private `:memory:` path would otherwise open a separate empty database).
2. **`test/postgres.integration.test.ts`** (`@prisma/orm-postgres/runtime` with in-memory `@electric-sql/pglite` `'memory://'`):
   - Bridges PGlite to `@prisma/orm-postgres` via `@electric-sql/pglite/node-postgres` (`createPgConfig(pglite)`) and `pg.Pool`.
   - Includes a targeted `connection.parse` normalization wrapper in the test helper so `pg` queries carrying Prisma's `TypeOverrides` `types` object do not cause `pg-protocol`'s `serialize.parse` (which expects an OID array) to fail during named prepared statement execution.
   - Both test files install a lightweight `AsyncLocalStorage`-backed OpenTelemetry `ContextManager` in `beforeEach`/`afterEach` so `context.active()` and `context.with(...)` work deterministically without external hook dependencies.

---

## 3. References Used

### Official Prisma 8 Architectural & SPI Authorities
1. **ADR 271 — Activity Lifecycle**: Defines the hierarchical activity tree (`statement`, `transaction`, client-defined hyphenated kinds such as `orm-call`) and the strict `activityStarted` -> `activityEnded` -> `activityFinalized` hook sequence.
2. **ADR 291 — Removal of `$on` Events**: Replaces legacy `$on` / `$use` callbacks with lifecycle middleware hooks.
3. **Authoring Custom Middleware & How Middleware Works**: Defines the plain-object middleware shape (`name`, optional `familyId`, lifecycle hooks, registration order in the client's `middleware` array, and `RUNTIME.MIDDLEWARE_FAMILY_MISMATCH`).
4. **Call for Extension Authors & Non-Ported — Tracing**: Identifies OpenTelemetry tracing middleware as a primary community extension target after `@prisma/instrumentation` was deliberately omitted from Prisma 8.

### Verified Package Artifacts Inspected Directly
- `@prisma/orm-framework@8.0.0-rc.28`:
  - `dist/components__runtime.d.mts` and `dist/runtime-BpKLAAKH.d.mts` (authoritative SPI TypeScript interfaces)
  - `dist/runtime-BlY0wJT6.mjs` (runtime behavior of `createActivityRecord`, `contextBeneath`, `streamStatement`, `executeStatement`, `startClientActivity`, `startTransactionActivity`, `checkMiddlewareCompatibility`)
  - `dist/contract-types-CiKWIMfr-By-toUdn.d.mts` (`Contract` metadata including `target` and `targetFamily`)
- `@prisma/orm-sqlite@8.0.0-rc.28` & `@prisma/orm-target-sqlite@8.0.0-rc.28`:
  - `skills/prisma-8/references/runtime.md`, `queries.md`, `contract.md`
  - `dist/runtime.d.mts`, `dist/contract-builder.d.mts`
  - `dist/driver__runtime.mjs` (`DatabaseSync` from `node:sqlite`)
- `@prisma/orm-postgres@8.0.0-rc.28` & `@prisma/orm-target-postgres@8.0.0-rc.28`:
  - `dist/runtime.d.mts`, `dist/contract-builder.d.mts`
  - `dist/runtime-3rk7YVHt.mjs` (`PostgresPoolDriverImpl`, `NamedCursor`, `serverTextTypes`)
- `@opentelemetry/api@1.9.0` & `@opentelemetry/sdk-trace-base@2.12.1` / `@opentelemetry/sdk-trace`:
  - `BasicTracerProvider`, `SimpleSpanProcessor`, `InMemorySpanExporter`, `ReadableSpan`, `Span.recordException`

---

## 4. Why Each Key Design Choice Was Made

1. **`CrossFamilyMiddleware` without `familyId` by default**: Setting `familyId: 'sql'` would break MongoDB users with `RUNTIME.MIDDLEWARE_FAMILY_MISMATCH`. Omitting `familyId` by default keeps the middleware genuinely database-agnostic while still exposing `familyId?: FamilyId` for consumers who want explicit runtime family checks.
2. **`Map<string, SpanEntry>` + `WeakMap<ActivityContext, string>`**: `ctx.parent` only exposes the parent's `ActivityContext`, not its `activity.id`. Pairing `Map` (for `take()` and `registrySize()`) with `WeakMap` (for `ctx.parent` lookup and ancestor walking) solves parent resolution cleanly without mutating `ctx.state` or introducing memory leaks.
3. **`take()` in `activityEnded` + defensive cleanup in `activityFinalized`**: Removing spans immediately on `activityEnded` prevents memory growth across long-lived servers, while keeping the defensive `take()` check in `activityFinalized` guarantees zero leaked spans even when an activity terminates abnormally.
4. **Ancestor walking in `resolveParentContext`**: When `shouldTrace` filters out a parent activity (e.g., `orm-call`), walking `cursor.parent` ensures child statements still attach to the enclosing `transaction` or active OTel parent span instead of becoming orphaned traces.
5. **Defensive `result.error` and optional result-field checks**: In Prisma `8.0.0-rc.28`, `TransactionEnded` has no `latencyMs`/`rowCount`, `StatementEnded` with `returns: 'stats'` has `stats.affectedRows` instead of `rowCount`, and `ActivityEndedResult` does not populate `result.error`. Checking each field safely avoids `undefined` attributes and avoids OpenTelemetry `recordException(undefined)` warnings while remaining forward-compatible if `result.error` is supplied.
6. **`useActiveParentForRoot = true` by default & registering last**: Together with registering the middleware last in the `middleware` array, root Prisma activities automatically become children of active HTTP/Sentry spans while still observing upstream middleware effects like cache hits.
7. **Strict PII boundary**: Never inspecting `params`, `values`, or reconstructing SQL from ASTs prevents sensitive user data from leaking into trace backends and preserves separation of concerns with audit/redaction middleware.
