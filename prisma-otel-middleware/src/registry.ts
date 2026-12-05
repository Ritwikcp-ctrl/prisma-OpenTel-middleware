import type { Context, Span } from '@opentelemetry/api';
import type { ActivityContext } from '@prisma/orm-framework/components/runtime';

/*
 * Active OpenTelemetry span and its bound context stored for a live Prisma activity.
 */
export interface SpanEntry {
  readonly span: Span;
  readonly context: Context;
}

/*
 * Leak-safe registry correlating Prisma 8 activities (`activity.id` and
 * `ActivityContext` references) with their active OpenTelemetry spans.
 *
 * Primary leak prevention uses {@link take} in `activityEnded`, backed by
 * defensive cleanup in `activityFinalized`. Parent lookup uses a `WeakMap` keyed
 * by `ActivityContext` so context references never prevent garbage collection.
 */
export class SpanRegistry {
  private readonly entries = new Map<string, SpanEntry>();
  private readonly contextIds = new WeakMap<ActivityContext, string>();

  /*
   * Registers a started span for `activityId` and indexes `ctx` so child
   * activities can resolve this span via `ctx.parent`.
   */
  set(activityId: string, ctx: ActivityContext, entry: SpanEntry): void {
    this.entries.set(activityId, entry);
    this.contextIds.set(ctx, activityId);
  }

  /*
   * Walks up the `ctx.parent` chain to find the nearest enclosing traced
   * activity's OpenTelemetry `Context`. Walking past untraced ancestors keeps
   * span nesting intact when `shouldTrace` skips an intermediate activity.
   */
  resolveParentContext(parentCtx: ActivityContext | undefined): Context | undefined {
    let cursor = parentCtx;
    while (cursor !== undefined) {
      const parentId = this.contextIds.get(cursor);
      if (parentId !== undefined) {
        const entry = this.entries.get(parentId);
        if (entry !== undefined) {
          return entry.context;
        }
      }
      cursor = cursor.parent;
    }
    return undefined;
  }

  
   // Atomically retrieves and removes the entry for `activityId`.
  // Returns `undefined` if the activity was already taken or never traced.
  
  take(activityId: string): SpanEntry | undefined {
    const entry = this.entries.get(activityId);
    if (entry !== undefined) {
      this.entries.delete(activityId);
    }
    return entry;
  }

  
   //Number of active spans currently held in the registry.
   
  get size(): number {
    return this.entries.size;
  }
}
