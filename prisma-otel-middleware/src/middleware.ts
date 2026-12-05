import {
  ROOT_CONTEXT,
  context,
  trace,
  type Context,
  type Tracer,
} from '@opentelemetry/api';
import type {
  Activity,
  ActivityContext,
  ActivityEndedResult,
  ActivityFinalizedResult,
} from '@prisma/orm-framework/components/runtime';
import { SpanRegistry } from './registry.js';
import {
  DEFAULT_MIDDLEWARE_NAME,
  DEFAULT_SERVICE_NAME,
  PACKAGE_VERSION,
  buildStartAttributes,
  finalizeSpanOnEnded,
  formatSpanName,
  formatTracerName,
} from './spans.js';
import type {
  OtelCrossFamilyMiddleware,
  OtelFamilyMiddleware,
  OtelMiddleware,
  OtelMiddlewareOptions,
} from './types.js';


export function createOtelMiddleware<
  const TOptions extends OtelMiddlewareOptions | undefined = undefined,
>(options?: TOptions): OtelMiddleware<TOptions> {
  const middlewareName = options?.name ?? DEFAULT_MIDDLEWARE_NAME;
  const serviceName = options?.serviceName ?? DEFAULT_SERVICE_NAME;
  const useActiveParentForRoot = options?.useActiveParentForRoot ?? true;
  const tracerName = formatTracerName(serviceName);
  const registry = new SpanRegistry();

  const getTracer = (): Tracer => {
    const provider = options?.tracerProvider;
    return provider !== undefined
      ? provider.getTracer(tracerName, PACKAGE_VERSION)
      : trace.getTracer(tracerName, PACKAGE_VERSION);
  };

  const resolveRootContext = (): Context =>
    useActiveParentForRoot ? context.active() : ROOT_CONTEXT;

  const baseMiddleware: OtelCrossFamilyMiddleware = {
    name: middlewareName,

    async activityStarted(activity: Activity, ctx: ActivityContext): Promise<void> {
      if (options?.shouldTrace !== undefined && !options.shouldTrace(activity, ctx)) {
        return;
      }

      const parentContext =
        ctx.parent !== undefined
          ? (registry.resolveParentContext(ctx.parent) ?? resolveRootContext())
          : resolveRootContext();

      const attributes = buildStartAttributes(
        activity,
        ctx,
        options?.dbSystem,
        options?.customAttributes,
      );
      const spanName = formatSpanName(serviceName, activity);
      const span = getTracer().startSpan(spanName, { attributes }, parentContext);
      const spanContext = trace.setSpan(parentContext, span);

      registry.set(activity.id, ctx, { span, context: spanContext });
    },

    async activityEnded(
      activity: Activity,
      result: ActivityEndedResult,
      _ctx: ActivityContext,
    ): Promise<void> {
      const entry = registry.take(activity.id);
      if (entry === undefined) {
        return;
      }

      finalizeSpanOnEnded(entry.span, result);
    },

    async activityFinalized(
      activity: Activity,
      result: ActivityFinalizedResult,
      _ctx: ActivityContext,
    ): Promise<void> {
      const entry = registry.take(activity.id);
      if (entry === undefined) {
        return;
      }

      entry.span.setAttribute('prisma.activity.finalized_outcome', result.outcome);
      entry.span.end();
    },

    registrySize(): number {
      return registry.size;
    },
  };

  if (options?.familyId !== undefined) {
    const familyMiddleware: OtelFamilyMiddleware = {
      ...baseMiddleware,
      familyId: options.familyId,
    };
    return familyMiddleware as OtelMiddleware<TOptions>;
  }

  return baseMiddleware as OtelMiddleware<TOptions>;
}
