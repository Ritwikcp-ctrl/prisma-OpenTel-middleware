import type { Attributes, TracerProvider } from '@opentelemetry/api';
import type {
  Activity,
  ActivityContext,
  CrossFamilyMiddleware,
  RuntimeMiddleware,
} from '@prisma/orm-framework/components/runtime';

/**
 * Prisma 8 database family identifier.
 *
 * Leave `familyId` unset when authoring database-agnostic middleware so it can
 * be attached to SQLite, PostgreSQL, MySQL, MariaDB, and MongoDB clients alike.
 * Setting `'sql'` or `'mongo'` restricts the middleware to that family and causes
 * `RUNTIME.MIDDLEWARE_FAMILY_MISMATCH` if attached to another family's runtime.
 */
export type FamilyId = 'sql' | 'mongo';

/**
 * OpenTelemetry `db.system` semantic convention values for Prisma 8 targets.
 */
export type DbSystem =
  | 'postgresql'
  | 'sqlite'
  | 'mongodb'
  | 'mysql'
  | 'mariadb'
  | (string & {});

/**
 * Configuration options for {@link createOtelMiddleware}.
 */
export interface OtelMiddlewareOptions {
  /**
   * Descriptive middleware name surfaced in Prisma error envelopes and logs.
   * Uniqueness is not enforced by Prisma 8.
   *
   * @default 'opentelemetry-tracing'
   */
  readonly name?: string;

  /**
   * Prefix used for span names (`${serviceName}.${activity.kind}`) and tracer
   * instrumentation scope (`${serviceName}-otel-middleware`).
   *
   * @default 'prisma'
   */
  readonly serviceName?: string;

  /**
   * Explicit database family restriction (`'sql'` or `'mongo'`).
   * Omit for database-agnostic {@link CrossFamilyMiddleware}.
   */
  readonly familyId?: FamilyId;

  /**
   * Explicit `db.system` attribute value. When omitted, the middleware infers it
   * from `ctx.contract.target` (e.g., `'postgres'` -> `'postgresql'`,
   * `'sqlite'` -> `'sqlite'`, `'mongo'` -> `'mongodb'`).
   */
  readonly dbSystem?: DbSystem;

  /**
   * When `true` and an activity has no Prisma parent (`ctx.parent === undefined`),
   * the span nests beneath `context.active()` (e.g., an active HTTP or Sentry span).
   * When `false`, root activities always start a fresh root trace (`ROOT_CONTEXT`).
   *
   * @default true
   */
  readonly useActiveParentForRoot?: boolean;

  /**
   * Optional sampling/filtering predicate invoked in `activityStarted` before any
   * span is created. Return `false` to skip tracing noisy activities.
   */
  readonly shouldTrace?: (activity: Activity, ctx: ActivityContext) => boolean;

  /**
   * Optional callback to attach custom OpenTelemetry attributes when a span starts.
   * Base `prisma.*` and `db.*` attributes take precedence over conflicting keys.
   */
  readonly customAttributes?: (activity: Activity, ctx: ActivityContext) => Attributes;

  /**
   * Optional OpenTelemetry `TracerProvider` override. Defaults to the global
   * provider registered via `@opentelemetry/api` `trace.setGlobalTracerProvider`.
   */
  readonly tracerProvider?: TracerProvider;
}

/**
 * Cross-family OpenTelemetry middleware instance returned by {@link createOtelMiddleware}.
 */
export interface OtelCrossFamilyMiddleware extends CrossFamilyMiddleware {
  /**
   * Returns the number of currently active (unended) spans held in the internal
   * registry. Exposed for leak verification in tests.
   */
  registrySize(): number;
}

/**
 * Family-restricted OpenTelemetry middleware instance returned when `familyId`
 * is explicitly configured.
 */
export interface OtelFamilyMiddleware extends RuntimeMiddleware {
  readonly familyId: FamilyId;
  /**
   * Returns the number of currently active (unended) spans held in the internal
   * registry. Exposed for leak verification in tests.
   */
  registrySize(): number;
}

/**
 * Resolves the returned middleware contract type based on whether `familyId`
 * is specified in options.
 */
export type OtelMiddleware<TOptions extends OtelMiddlewareOptions | undefined = undefined> =
  TOptions extends { readonly familyId: FamilyId }
    ? OtelFamilyMiddleware
    : OtelCrossFamilyMiddleware;
