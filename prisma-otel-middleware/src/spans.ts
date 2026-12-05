import {
  SpanStatusCode,
  type Attributes,
  type Exception,
  type Span,
} from '@opentelemetry/api';
import type {
  Activity,
  ActivityContext,
  ActivityEndedResult,
} from '@prisma/orm-framework/components/runtime';
import type { DbSystem } from './types.js';

export const PACKAGE_VERSION = '0.1.1';
export const DEFAULT_SERVICE_NAME = 'prisma';
export const DEFAULT_MIDDLEWARE_NAME = 'opentelemetry-tracing';

const TARGET_TO_DB_SYSTEM: Record<string, DbSystem> = {
  postgres: 'postgresql',
  postgresql: 'postgresql',
  sqlite: 'sqlite',
  mongo: 'mongodb',
  mongodb: 'mongodb',
  mysql: 'mysql',
  mariadb: 'mariadb',
};

/**
 * Formats the OpenTelemetry tracer scope name (`${serviceName}-otel-middleware`).
 */
export function formatTracerName(serviceName: string): string {
  return `${serviceName}-otel-middleware`;
}

/**
 * Maps a Prisma 8 activity to its OpenTelemetry span name (`${serviceName}.${activity.kind}`).
 */
export function formatSpanName(serviceName: string, activity: Activity): string {
  return `${serviceName}.${activity.kind}`;
}

/*
 * Resolves `db.system` from explicit option, `ctx.contract`, or `plan.meta`.
 */
export function resolveDbSystem(
  explicitDbSystem: DbSystem | undefined,
  activity: Activity,
  ctx: ActivityContext,
): DbSystem {
  if (explicitDbSystem !== undefined && explicitDbSystem.length > 0) {
    return explicitDbSystem;
  }

  const contract = ctx.contract as
    | { readonly target?: unknown; readonly targetFamily?: unknown }
    | undefined;
  const contractTarget =
    typeof contract?.target === 'string' ? contract.target.toLowerCase() : undefined;
  if (contractTarget !== undefined && contractTarget.length > 0) {
    return TARGET_TO_DB_SYSTEM[contractTarget] ?? contractTarget;
  }

  if (activity.kind === 'statement') {
    const planMeta = activity.plan?.meta as
      | { readonly target?: unknown; readonly targetFamily?: unknown }
      | undefined;
    const planTarget =
      typeof planMeta?.target === 'string' ? planMeta.target.toLowerCase() : undefined;
    if (planTarget !== undefined && planTarget.length > 0) {
      return TARGET_TO_DB_SYSTEM[planTarget] ?? planTarget;
    }
  }

  const contractFamily =
    typeof contract?.targetFamily === 'string'
      ? contract.targetFamily.toLowerCase()
      : undefined;
  if (contractFamily !== undefined && contractFamily.length > 0) {
    return TARGET_TO_DB_SYSTEM[contractFamily] ?? contractFamily;
  }

  return 'unknown';
}

/**
 * Builds initial span attributes for `activityStarted`.
 *
 * Strictly avoids reading parameter values or reconstructing SQL text from ASTs:
 * `db.statement` is attached only if a pre-lowered SQL template string is
 * already present on `activity.plan.sql`.
 */
export function buildStartAttributes(
  activity: Activity,
  ctx: ActivityContext,
  explicitDbSystem: DbSystem | undefined,
  customAttributes?: ((activity: Activity, ctx: ActivityContext) => Attributes) | undefined,
): Attributes {
  const custom = customAttributes?.(activity, ctx);
  const attributes: Attributes = custom !== undefined ? { ...custom } : {};

  attributes['prisma.activity.kind'] = activity.kind;
  attributes['prisma.activity.id'] = activity.id;
  attributes['db.system'] = resolveDbSystem(explicitDbSystem, activity, ctx);

  if (activity.kind === 'statement') {
    const planWithSql = activity.plan as { readonly sql?: unknown } | undefined;
    if (typeof planWithSql?.sql === 'string' && planWithSql.sql.length > 0) {
      attributes['db.statement'] = planWithSql.sql;
    }
    if (typeof activity.returns === 'string') {
      attributes['prisma.statement.returns'] = activity.returns;
    }
  }

  return attributes;
}

function isRecordExceptionInput(value: unknown): value is Exception {
  if (value instanceof Error || typeof value === 'string') {
    return true;
  }
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return 'message' in value || 'name' in value || 'code' in value;
}

/**
 * Applies outcome, timing, row-count, and status semantics to a span on `activityEnded`.
 */
export function finalizeSpanOnEnded(span: Span, result: ActivityEndedResult): void {
  span.setAttribute('prisma.activity.outcome', result.outcome);

  if ('latencyMs' in result && typeof result.latencyMs === 'number') {
    span.setAttribute('prisma.activity.latency_ms', result.latencyMs);
  }

  if ('rowCount' in result && typeof result.rowCount === 'number') {
    span.setAttribute('prisma.activity.row_count', result.rowCount);
  }

  if (
    'stats' in result &&
    result.stats !== undefined &&
    typeof result.stats.affectedRows === 'number'
  ) {
    span.setAttribute('prisma.activity.affected_rows', result.stats.affectedRows);
  }

  if ('source' in result && typeof result.source === 'string') {
    span.setAttribute('prisma.activity.source', result.source);
  }

  if (result.outcome === 'failed') {
    const maybeError = (result as { readonly error?: unknown }).error;
    if (maybeError !== undefined && maybeError !== null) {
      span.recordException(
        isRecordExceptionInput(maybeError) ? maybeError : String(maybeError),
      );
    }
    const message =
      maybeError instanceof Error
        ? maybeError.message
        : typeof maybeError === 'string'
          ? maybeError
          : undefined;
    span.setStatus(
      message !== undefined
        ? { code: SpanStatusCode.ERROR, message }
        : { code: SpanStatusCode.ERROR },
    );
  } else if (result.outcome === 'stopped') {
    span.setAttribute('prisma.activity.stopped', true);
    // Intentionally leave span status UNSET when the caller stopped reading early.
  } else if (result.outcome === 'succeeded') {
    span.setStatus({ code: SpanStatusCode.OK });
  }

  span.end();
}
