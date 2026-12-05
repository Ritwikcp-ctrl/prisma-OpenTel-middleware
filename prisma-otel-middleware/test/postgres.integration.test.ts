import { AsyncLocalStorage } from 'node:async_hooks';
import { PGlite } from '@electric-sql/pglite';
import { createPgConfig } from '@electric-sql/pglite/node-postgres';
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  context,
  trace,
  type Context,
  type ContextManager,
} from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { CrossFamilyMiddleware } from '@prisma/orm-framework/components/runtime';
import {
  defineContract,
  postgres18,
  postgresDriver,
} from '@prisma/orm-postgres/contract-builder';
import postgres from '@prisma/orm-postgres/runtime';
import { Pool, type PoolConfig } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOtelMiddleware } from '../src/index.js';

const postgresContract = defineContract(
  { requiredCapabilities: [...postgres18, ...postgresDriver] },
  ({ field, model, type }) => ({
    models: {
      User: model('User', {
        fields: {
          id: field.column(type.Int()).id(),
          email: field.column(type.String()).unique(),
          name: field.column(type.String()),
        },
      }).sql({ table: 'user' }),
    },
  }),
);

function createAlsContextManager(): ContextManager {
  const als = new AsyncLocalStorage<Context>();
  const manager: ContextManager = {
    active: () => als.getStore() ?? ROOT_CONTEXT,
    with: (ctx, fn, thisArg, ...args) =>
      als.run(ctx, () => fn.apply(thisArg, args)),
    bind: (ctx, target) =>
      typeof target === 'function'
        ? ((...args: unknown[]) => als.run(ctx, target as (...a: unknown[]) => unknown, ...args)) as unknown as typeof target
        : target,
    enable: () => manager,
    disable: () => {
      als.disable();
      return manager;
    },
  };
  return manager;
}

describe('Prisma 8 PostgreSQL (PGlite) OpenTelemetry Middleware Integration', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    context.setGlobalContextManager(createAlsContextManager());
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
  });

  afterEach(async () => {
    await provider.shutdown();
    exporter.reset();
    context.disable();
  });

  async function createTestDb(options?: Parameters<typeof createOtelMiddleware>[0]) {
    // Use PGlite in-memory ('memory://' / pglite://memory) bridged to pg.Pool
    const pglite = await PGlite.create('memory://');
    await pglite.exec(
      'CREATE TABLE "user" ("id" INTEGER PRIMARY KEY, "email" TEXT NOT NULL UNIQUE, "name" TEXT NOT NULL)',
    );

    const pgConfig = createPgConfig(pglite);
    // @electric-sql/pglite/node-postgres passes the full Query object to pg-protocol's
    // serialize.parse(); strip non-array TypeOverrides `types` so named prepared
    // statements issued by @prisma/orm-postgres work cleanly against PGlite.
    const origParse = pgConfig.connection.parse.bind(pgConfig.connection);
    pgConfig.connection.parse = (query: { types?: unknown } & Record<string, unknown>) =>
      origParse(Array.isArray(query?.types) ? query : { ...query, types: undefined });

    const pool = new Pool(pgConfig as unknown as PoolConfig);
    const otelMiddleware = createOtelMiddleware({
      tracerProvider: provider,
      ...options,
    });
    const asCrossFamily: CrossFamilyMiddleware = otelMiddleware;

    const db = postgres({
      contract: postgresContract,
      pg: pool,
      middleware: [asCrossFamily],
      log: { info() {}, warn() {}, error() {} },
    });

    const close = async (): Promise<void> => {
      await db.close();
      await pool.end();
      await pglite.close();
    };

    return { db, otelMiddleware, close };
  }

  it('emits spans for ORM queries with db.system=postgresql, OK status, and statement -> orm-call nesting', async () => {
    const { db, otelMiddleware, close } = await createTestDb();

    try {
      await db.orm.public.User.create({
        id: 1,
        email: 'alice@example.com',
        name: 'Alice',
      });
      await db.orm.public.User.create({
        id: 2,
        email: 'bob@example.com',
        name: 'Bob',
      });
      exporter.reset();

      const users = await db.orm.public.User.orderBy((u) => u.id.asc()).all();
      expect(users).toHaveLength(2);

      const spans = exporter.getFinishedSpans();
      const ormSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'orm-call',
      );
      const statementSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'statement',
      );

      expect(ormSpan).toBeDefined();
      expect(statementSpan).toBeDefined();

      expect(ormSpan!.name).toBe('prisma.orm-call');
      expect(ormSpan!.attributes['db.system']).toBe('postgresql');
      expect(ormSpan!.attributes['prisma.activity.outcome']).toBe('succeeded');
      expect(ormSpan!.status.code).toBe(SpanStatusCode.OK);

      expect(statementSpan!.name).toBe('prisma.statement');
      expect(statementSpan!.attributes['db.system']).toBe('postgresql');
      expect(statementSpan!.attributes['prisma.activity.outcome']).toBe('succeeded');
      expect(statementSpan!.attributes['prisma.activity.row_count']).toBe(2);
      expect(typeof statementSpan!.attributes['prisma.activity.latency_ms']).toBe(
        'number',
      );
      expect(statementSpan!.status.code).toBe(SpanStatusCode.OK);

      // Verify statement span nests beneath orm-call span
      expect(statementSpan!.parentSpanContext?.spanId).toBe(
        ormSpan!.spanContext().spanId,
      );
      expect(statementSpan!.spanContext().traceId).toBe(
        ormSpan!.spanContext().traceId,
      );

      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await close();
    }
  });

  it('nests statements and orm-calls beneath transaction spans', async () => {
    const { db, otelMiddleware, close } = await createTestDb({
      serviceName: 'billing',
    });

    try {
      await db.transaction(async (tx) => {
        await tx.orm.public.User.create({
          id: 10,
          email: 'tx@example.com',
          name: 'TxUser',
        });
        const found = await tx.orm.public.User.first({ id: 10 });
        expect(found?.email).toBe('tx@example.com');
      });

      const spans = exporter.getFinishedSpans();
      const txSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'transaction',
      );
      const ormSpans = spans.filter(
        (s) => s.attributes['prisma.activity.kind'] === 'orm-call',
      );
      const statementSpans = spans.filter(
        (s) => s.attributes['prisma.activity.kind'] === 'statement',
      );

      expect(txSpan).toBeDefined();
      expect(txSpan!.name).toBe('billing.transaction');
      expect(txSpan!.attributes['db.system']).toBe('postgresql');
      expect(txSpan!.instrumentationScope.name).toBe('billing-otel-middleware');
      expect(txSpan!.status.code).toBe(SpanStatusCode.OK);

      expect(ormSpans.length).toBeGreaterThanOrEqual(2);
      for (const ormSpan of ormSpans) {
        expect(ormSpan.name).toBe('billing.orm-call');
        expect(ormSpan.parentSpanContext?.spanId).toBe(
          txSpan!.spanContext().spanId,
        );
        expect(ormSpan.spanContext().traceId).toBe(txSpan!.spanContext().traceId);
      }

      expect(statementSpans.length).toBeGreaterThanOrEqual(2);
      for (const stmt of statementSpans) {
        expect(stmt.spanContext().traceId).toBe(txSpan!.spanContext().traceId);
      }

      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await close();
    }
  });

  it('records failed queries with SpanStatusCode.ERROR and outcome=failed', async () => {
    const { db, otelMiddleware, close } = await createTestDb();

    try {
      await expect(
        db.execute(
          db.raw.sql`DELETE FROM "non_existent_table"`.affectedCount().build(),
        ),
      ).rejects.toThrow();

      const spans = exporter.getFinishedSpans();
      const failedSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'statement',
      );

      expect(failedSpan).toBeDefined();
      expect(failedSpan!.attributes['prisma.activity.outcome']).toBe('failed');
      expect(failedSpan!.attributes['db.system']).toBe('postgresql');
      expect(failedSpan!.status.code).toBe(SpanStatusCode.ERROR);
      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await close();
    }
  });

  it('leaks zero spans across many successful and failing queries', async () => {
    const { db, otelMiddleware, close } = await createTestDb();

    try {
      for (let i = 1; i <= 25; i++) {
        await db.orm.public.User.create({
          id: i,
          email: `pguser${i}@example.com`,
          name: `PG User ${i}`,
        });
        await db.orm.public.User.where((u) => u.id.eq(i)).all();
      }

      for (let i = 0; i < 10; i++) {
        await expect(
          db.orm.public.User.create({
            id: 1,
            email: 'duplicate@example.com',
            name: 'Dup',
          }),
        ).rejects.toThrow();
      }

      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await close();
    }
  });

  it('starts a fresh root trace when useActiveParentForRoot is false', async () => {
    const { db, otelMiddleware, close } = await createTestDb({
      useActiveParentForRoot: false,
    });

    try {
      await db.orm.public.User.create({
        id: 1,
        email: 'root@example.com',
        name: 'Root',
      });
      exporter.reset();

      const httpTracer = provider.getTracer('http-server');
      const httpSpan = httpTracer.startSpan('GET /pg-users');
      await context.with(trace.setSpan(ROOT_CONTEXT, httpSpan), async () => {
        await db.orm.public.User.all();
      });
      httpSpan.end();

      const spans = exporter.getFinishedSpans();
      const ormSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'orm-call',
      );

      expect(ormSpan).toBeDefined();
      expect(ormSpan!.parentSpanContext?.spanId).toBeUndefined();
      expect(ormSpan!.spanContext().traceId).not.toBe(
        httpSpan.spanContext().traceId,
      );
      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await close();
    }
  });

  it('rejects mismatched familyId at client startup with RUNTIME.MIDDLEWARE_FAMILY_MISMATCH', async () => {
    const pglite = await PGlite.create('memory://');
    const pool = new Pool(createPgConfig(pglite) as unknown as PoolConfig);
    const mongoOnlyMiddleware = createOtelMiddleware({
      familyId: 'mongo',
      tracerProvider: provider,
    });

    const db = postgres({
      contract: postgresContract,
      pg: pool,
      middleware: [mongoOnlyMiddleware as unknown as CrossFamilyMiddleware],
    });

    try {
      await expect(db.orm.public.User.all()).rejects.toMatchObject({
        code: 'RUNTIME.MIDDLEWARE_FAMILY_MISMATCH',
      });
    } finally {
      await db.close();
      await pool.end();
      await pglite.close();
    }
  });
});
