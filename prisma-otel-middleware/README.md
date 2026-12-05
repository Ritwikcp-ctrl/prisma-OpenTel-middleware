# @ritwikcp-ctrl/prisma-otel-middleware

Production-ready OpenTelemetry tracing middleware for **Prisma 8**, built exclusively on Prisma 8's public `CrossFamilyMiddleware` SPI (`@prisma/orm-framework/components/runtime`) and the ADR 271 activity lifecycle (`activityStarted`, `activityEnded`, `activityFinalized`).

Prisma 8 deliberately removed `@prisma/instrumentation` and legacy `$on` / `$use` event hooks in favor of composable runtime middleware. `@ritwikcp-ctrl/prisma-otel-middleware` fills that observability gap with zero private APIs, zero monkey-patching, and leak-free span tracking across **SQLite**, **PostgreSQL**, **MySQL**, **MariaDB**, and **MongoDB**.

---

## Features

- **100% Public Prisma 8 SPI** — Plain `CrossFamilyMiddleware` object using `activityStarted`, `activityEnded`, and `activityFinalized` (ADR 271 & ADR 291 compliant).
- **Cross-Database by Default** — Works out of the box with `@prisma/orm-sqlite`, `@prisma/orm-postgres`, and `@prisma/orm-mongo` (`familyId` omitted unless explicitly configured).
- **Accurate Span Nesting** — Reconstructs the Prisma activity tree (`transaction` -> `orm-call` -> `statement`, plus custom `<client-kind>` activities) and nests root Prisma spans under active HTTP / Sentry OpenTelemetry contexts.
- **Leak-Free Span Registry** — Atomic `take()` removal on `activityEnded` plus defensive cleanup in `activityFinalized` guarantees zero leaked spans even on abrupt cancellation or query failure.
- **No PII in Spans** — Parameter values are never read or attached; `db.statement` is only populated when a pre-lowered SQL template string is already present on the activity.
- **Sampling & Custom Attributes** — Filter noisy activities (`shouldTrace`) before span creation and attach custom span attributes (`customAttributes`).
- **Strict TypeScript** — Built with `strict: true`, `exactOptionalPropertyTypes: true`, and full `.d.ts` declarations.

---

## Installation

```bash
npm install @ritwikcp-ctrl/prisma-otel-middleware @opentelemetry/api
```

### Peer Dependencies

| Package | Version | Notes |
| --- | --- | --- |
| `@opentelemetry/api` | `^1.9.0` | Required OpenTelemetry API |
| `@prisma/orm-framework` | `^8.0.0-rc.28` | Included automatically via `@prisma/orm-sqlite`, `@prisma/orm-postgres`, or `@prisma/orm-mongo` |

---

## Quick Start & Registration

Register `createOtelMiddleware(...)` **last** in your client's `middleware` array:
1. Root Prisma spans automatically nest beneath any active HTTP or Sentry span (`useActiveParentForRoot: true`, the default).
2. Upstream middleware (such as `@prisma/orm-extension-middleware-cache`, `lints()`, and `budgets()`) run first, while `activityEnded` still observes cache hits (`prisma.activity.source = 'middleware'`).

### SQLite (`@prisma/orm-sqlite/runtime`)

```typescript
import sqlite from '@prisma/orm-sqlite/runtime';
import { contractFromJson } from '@prisma/orm-sqlite/static';
import { createOtelMiddleware } from '@ritwikcp-ctrl/prisma-otel-middleware';
import type { Contract } from './contract.d.js';
import contractJson from './contract.json' with { type: 'json' };

export const contract = contractFromJson<Contract>(contractJson);

export const db = sqlite({
  contract,
  path: process.env['DATABASE_PATH'] ?? './dev.db',
  middleware: [
    createOtelMiddleware({
      serviceName: 'my-app',
    }),
  ],
});
```

### PostgreSQL (`@prisma/orm-postgres/runtime`)

```typescript
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import { budgets, lints } from '@prisma/orm-postgres/family-runtime';
import { createOtelMiddleware } from '@ritwikcp-ctrl/prisma-otel-middleware';
import type { Contract } from './contract.d.js';
import contractJson from './contract.json' with { type: 'json' };

export const contract = contractFromJson<Contract>(contractJson);

export const db = postgres({
  contract,
  url: process.env['DATABASE_URL']!,
  middleware: [
    lints(),
    budgets({ maxRows: 10_000 }),
    createOtelMiddleware({
      serviceName: 'orders-service',
    }),
  ],
});
```

### MongoDB (`@prisma/orm-mongo/runtime`)

Because `createOtelMiddleware()` omits `familyId` by default, it satisfies `CrossFamilyMiddleware` and attaches to MongoDB clients without triggering `RUNTIME.MIDDLEWARE_FAMILY_MISMATCH`:

```typescript
import mongo from '@prisma/orm-mongo/runtime';
import { contractFromJson } from '@prisma/orm-mongo/static';
import { createOtelMiddleware } from '@ritwikcp-ctrl/prisma-otel-middleware';
import type { Contract } from './contract.d.js';
import contractJson from './contract.json' with { type: 'json' };

export const contract = contractFromJson<Contract>(contractJson);

export const db = mongo({
  contract,
  url: process.env['DATABASE_URL']!,
  middleware: [
    createOtelMiddleware({
      serviceName: 'catalog-service',
    }),
  ],
});
```

---

## Configuration Options

```typescript
import { createOtelMiddleware } from '@ritwikcp-ctrl/prisma-otel-middleware';

const otelMiddleware = createOtelMiddleware({
  name: 'opentelemetry-tracing',
  serviceName: 'orders-service',
  useActiveParentForRoot: true,
  shouldTrace: (activity) => activity.kind !== 'orm-call',
  customAttributes: (activity, ctx) => ({
    'prisma.scope': ctx.scope,
    'prisma.in_transaction': ctx.inTransaction(),
  }),
});
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `'opentelemetry-tracing'` | Descriptive middleware label surfaced in Prisma error messages. |
| `serviceName` | `string` | `'prisma'` | Prefix for span names (`${serviceName}.${activity.kind}`) and tracer scope (`${serviceName}-otel-middleware`). |
| `familyId` | `'sql' \| 'mongo'` | `undefined` | Optional family restriction. Omit for database-agnostic `CrossFamilyMiddleware`. Setting a mismatched family throws `RUNTIME.MIDDLEWARE_FAMILY_MISMATCH` at startup. |
| `dbSystem` | `DbSystem` | Auto-detected from `ctx.contract.target` | Sets `db.system` (`'postgresql'`, `'sqlite'`, `'mongodb'`, `'mysql'`, `'mariadb'`). |
| `useActiveParentForRoot` | `boolean` | `true` | When no Prisma parent exists, nests under `context.active()`. Set `false` to always start a new root trace (`ROOT_CONTEXT`). |
| `shouldTrace` | `(activity, ctx) => boolean` | `undefined` | Sampling/filtering predicate evaluated before span creation. Child activities still nest beneath the nearest traced ancestor. |
| `customAttributes` | `(activity, ctx) => Attributes` | `undefined` | Attaches custom span attributes on start. Base `prisma.*` and `db.*` attributes take precedence. |
| `tracerProvider` | `TracerProvider` | Global `trace` API | Optional OpenTelemetry `TracerProvider` override (useful for isolated test suites). |

---

## Span Model & Attributes

| Activity Kind | Span Name | Attributes |
| --- | --- | --- |
| `transaction` | `${serviceName}.transaction` | `prisma.activity.kind`, `prisma.activity.id`, `db.system` |
| `orm-call` | `${serviceName}.orm-call` | `prisma.activity.kind`, `prisma.activity.id`, `db.system` |
| `statement` | `${serviceName}.statement` | `prisma.activity.kind`, `prisma.activity.id`, `db.system`, `prisma.statement.returns`, optional `db.statement` (template metadata only) |
| `<client-kind>` | `${serviceName}.<client-kind>` | `prisma.activity.kind`, `prisma.activity.id`, `db.system` |

### End & Finalization Attributes

- `prisma.activity.outcome` — `'succeeded' | 'failed' | 'stopped'`
- `prisma.activity.latency_ms` — execution latency in ms (from `result.latencyMs`, when present)
- `prisma.activity.row_count` — returned row count (from `result.rowCount`, when present)
- `prisma.activity.affected_rows` — affected row count (from `result.stats.affectedRows`, when present)
- `prisma.activity.source` — `'driver' | 'middleware' | 'client'` (when present)
- `prisma.activity.stopped` — `true` when `outcome === 'stopped'` (span status stays `UNSET`)
- `prisma.activity.finalized_outcome` — `'committed' | 'rolled-back' | 'unknown'` (recorded if `activityFinalized` performs defensive cleanup)

### Span Status Semantics

- `succeeded` -> `SpanStatusCode.OK`
- `failed` -> `SpanStatusCode.ERROR` (plus `span.recordException(result.error)` if an error payload is attached)
- `stopped` -> `SpanStatusCode.UNSET` with `prisma.activity.stopped = true`

### PII Safety

Parameter values (`params`, `values`) are **never** inspected or emitted onto spans. `db.statement` is only attached if a pre-lowered SQL template string already exists on `activity.plan.sql`; pre-lowering AST plans are never reconstructed into SQL strings. Value-level redaction belongs to dedicated audit middleware.

---

## Graceful Shutdown

Applications are responsible for shutting down the OpenTelemetry `BasicTracerProvider` (and closing the Prisma client) on `SIGTERM` / `SIGINT` so buffered spans are flushed before process exit:

```typescript
import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  BatchSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { db } from './prisma/db.js';

const provider = new BasicTracerProvider({
  spanProcessors: [new BatchSpanProcessor(exporter)],
});
trace.setGlobalTracerProvider(provider);

async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}, flushing telemetry and closing database...`);
  await db.close();
  await provider.shutdown();
  process.exit(0);
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
```

---

## Development & Verification

```bash
# Build TypeScript + declarations
npm run build

# Typecheck
npm run typecheck

# Run SQLite & PostgreSQL (PGlite) integration suites
npm test
```

> **Note on SQLite Tests:** `@prisma/orm-sqlite` uses Node.js's built-in `node:sqlite` (`DatabaseSync`), which requires Node.js `>=22.13` / `>=24` to execute `test:sqlite`.

---

## License

[MIT](./LICENSE)
