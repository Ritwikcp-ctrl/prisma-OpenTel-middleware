import { AsyncLocalStorage } from 'node:async_hooks';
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
import { defineContract } from '@prisma/orm-sqlite/contract-builder';
import sqlite from '@prisma/orm-sqlite/runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOtelMiddleware } from '../src/index.js';

const sqliteContract = defineContract({}, ({ field, model, type }) => ({
  models: {
    User: model('User', {
      fields: {
        id: field.column(type.Int()).id(),
        email: field.column(type.String()).unique(),
        name: field.column(type.String()),
      },
    }).sql({ table: 'user' }),
  },
}));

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

describe('Prisma 8 SQLite OpenTelemetry Middleware Integration', () => {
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

  async function createTestDb(
    options?: Parameters<typeof createOtelMiddleware>[0],
    dbPath = ':memory:',
  ) {
    const otelMiddleware = createOtelMiddleware({
      tracerProvider: provider,
      ...options,
    });
    // Ensure return value satisfies CrossFamilyMiddleware SPI
    const asCrossFamily: CrossFamilyMiddleware = otelMiddleware;

    const db = sqlite({
      contract: sqliteContract,
      path: dbPath,
      middleware: [asCrossFamily],
      log: { info() {}, warn() {}, error() {} },
    });

    await db.execute(
      db.raw
        .sql`CREATE TABLE IF NOT EXISTS "user" ("id" INTEGER PRIMARY KEY, "email" TEXT NOT NULL UNIQUE, "name" TEXT NOT NULL)`
        .affectedCount()
        .build(),
    );

    // Clear DDL setup spans so tests only inspect query/transaction spans under test
    exporter.reset();

    return { db, otelMiddleware };
  }

  it('emits spans for ORM queries with correct attributes, status, and statement -> orm-call nesting', async () => {
    const { db, otelMiddleware } = await createTestDb();

    try {
      await db.orm.User.create({ id: 1, email: 'alice@example.com', name: 'Alice' });
      await db.orm.User.create({ id: 2, email: 'bob@example.com', name: 'Bob' });
      exporter.reset();

      const users = await db.orm.User.orderBy((u) => u.id.asc()).all();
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
      expect(ormSpan!.attributes['db.system']).toBe('sqlite');
      expect(ormSpan!.attributes['prisma.activity.outcome']).toBe('succeeded');
      expect(ormSpan!.status.code).toBe(SpanStatusCode.OK);

      expect(statementSpan!.name).toBe('prisma.statement');
      expect(statementSpan!.attributes['db.system']).toBe('sqlite');
      expect(statementSpan!.attributes['prisma.activity.outcome']).toBe('succeeded');
      expect(statementSpan!.attributes['prisma.activity.row_count']).toBe(2);
      expect(typeof statementSpan!.attributes['prisma.activity.latency_ms']).toBe('number');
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
      await db.close();
    }
  });

  it('nests statements and orm-calls beneath transaction spans', async () => {
    const { db, otelMiddleware } = await createTestDb(
      { serviceName: 'orders' },
      `file:otel_sqlite_tx_${Date.now()}?mode=memory&cache=shared`,
    );

    try {
      await db.transaction(async (tx) => {
        await tx.orm.User.create({
          id: 10,
          email: 'tx@example.com',
          name: 'TxUser',
        });
        const found = await tx.orm.User.first({ id: 10 });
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
      expect(txSpan!.name).toBe('orders.transaction');
      expect(txSpan!.instrumentationScope.name).toBe('orders-otel-middleware');
      expect(txSpan!.status.code).toBe(SpanStatusCode.OK);

      expect(ormSpans.length).toBeGreaterThanOrEqual(2);
      for (const ormSpan of ormSpans) {
        expect(ormSpan.name).toBe('orders.orm-call');
        expect(ormSpan.parentSpanContext?.spanId).toBe(txSpan!.spanContext().spanId);
        expect(ormSpan.spanContext().traceId).toBe(txSpan!.spanContext().traceId);
      }

      expect(statementSpans.length).toBeGreaterThanOrEqual(2);
      for (const stmt of statementSpans) {
        expect(stmt.spanContext().traceId).toBe(txSpan!.spanContext().traceId);
      }

      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('records failed queries with SpanStatusCode.ERROR and outcome=failed', async () => {
    const { db, otelMiddleware } = await createTestDb();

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
      expect(failedSpan!.attributes['db.system']).toBe('sqlite');
      expect(failedSpan!.status.code).toBe(SpanStatusCode.ERROR);
      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('marks early-stopped streams with prisma.activity.stopped=true and UNSET status', async () => {
    const { db, otelMiddleware } = await createTestDb();

    try {
      await db.orm.User.create({ id: 1, email: 'a@example.com', name: 'A' });
      await db.orm.User.create({ id: 2, email: 'b@example.com', name: 'B' });
      exporter.reset();

      const plan = db.sql.user.select('id', 'email').build();
      for await (const _row of db.query(plan)) {
        break;
      }

      const spans = exporter.getFinishedSpans();
      const stoppedSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'statement',
      );

      expect(stoppedSpan).toBeDefined();
      expect(stoppedSpan!.attributes['prisma.activity.outcome']).toBe('stopped');
      expect(stoppedSpan!.attributes['prisma.activity.stopped']).toBe(true);
      expect(stoppedSpan!.status.code).toBe(SpanStatusCode.UNSET);
      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('leaks zero spans across many successful and failing queries', async () => {
    const { db, otelMiddleware } = await createTestDb();

    try {
      for (let i = 1; i <= 25; i++) {
        await db.orm.User.create({
          id: i,
          email: `user${i}@example.com`,
          name: `User ${i}`,
        });
        await db.orm.User.where((u) => u.id.eq(i)).all();
      }

      for (let i = 0; i < 10; i++) {
        await expect(
          db.orm.User.create({
            id: 1,
            email: 'duplicate@example.com',
            name: 'Dup',
          }),
        ).rejects.toThrow();
      }

      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('supports shouldTrace filtering, customAttributes, and useActiveParentForRoot', async () => {
    const { db, otelMiddleware } = await createTestDb({
      shouldTrace: (activity) => activity.kind !== 'orm-call',
      customAttributes: () => ({ 'prisma.custom.env': 'test' }),
      useActiveParentForRoot: true,
    });

    try {
      await db.orm.User.create({ id: 1, email: 'parent@example.com', name: 'Parent' });
      exporter.reset();

      const httpTracer = provider.getTracer('http-server');
      const httpSpan = httpTracer.startSpan('GET /users');
      await context.with(trace.setSpan(ROOT_CONTEXT, httpSpan), async () => {
        await db.orm.User.all();
      });
      httpSpan.end();

      const spans = exporter.getFinishedSpans();
      const ormSpans = spans.filter(
        (s) => s.attributes['prisma.activity.kind'] === 'orm-call',
      );
      const stmtSpan = spans.find(
        (s) => s.attributes['prisma.activity.kind'] === 'statement',
      );

      expect(ormSpans).toHaveLength(0);
      expect(stmtSpan).toBeDefined();
      expect(stmtSpan!.attributes['prisma.custom.env']).toBe('test');
      expect(stmtSpan!.parentSpanContext?.spanId).toBe(
        httpSpan.spanContext().spanId,
      );
      expect(otelMiddleware.registrySize()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('rejects mismatched familyId at client startup with RUNTIME.MIDDLEWARE_FAMILY_MISMATCH', async () => {
    const mongoOnlyMiddleware = createOtelMiddleware({
      familyId: 'mongo',
      tracerProvider: provider,
    });

    const db = sqlite({
      contract: sqliteContract,
      path: ':memory:',
      middleware: [mongoOnlyMiddleware as unknown as CrossFamilyMiddleware],
    });

    try {
      await expect(db.orm.User.all()).rejects.toMatchObject({
        code: 'RUNTIME.MIDDLEWARE_FAMILY_MISMATCH',
      });
    } finally {
      await db.close();
    }
  });

  it('cleans up defensively in activityFinalized when activityEnded never fires', async () => {
    const otelMiddleware = createOtelMiddleware({ tracerProvider: provider });
    const activity = {
      id: 'abrupt-tx-id',
      kind: 'transaction' as const,
      annotations: new Map(),
    };
    const ctx = {
      contract: sqliteContract,
      mode: 'strict' as const,
      now: () => Date.now(),
      log: { info() {}, warn() {}, error() {} },
      contentHash: async () => 'hash',
      scope: 'runtime' as const,
      parent: undefined,
      state: () => ({}),
      inTransaction: () => false,
    };

    await otelMiddleware.activityStarted?.(activity, ctx);
    expect(otelMiddleware.registrySize()).toBe(1);

    await otelMiddleware.activityFinalized?.(
      activity,
      { outcome: 'rolled-back' },
      ctx,
    );
    expect(otelMiddleware.registrySize()).toBe(0);

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes['prisma.activity.finalized_outcome']).toBe(
      'rolled-back',
    );
  });
});
