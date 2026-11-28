import type { MongooseQueryMiddleware, Schema } from "mongoose";
import { analyzeExplain } from "../engine/analyze.js";
import type { IndexCache } from "../engine/indexes.js";
import {
  type CircuitBreaker,
  type DeduplicationCache,
  type ExplainQueue,
  buildDedupeKey,
  shouldExplain,
} from "../engine/sampler.js";
import type { ResolvedLensConfig } from "../types/config.types.js";
import type { LensReport } from "../types/report.types.js";

// ---------------------------------------------------------------------------
// Supported operations
// ---------------------------------------------------------------------------

const QUERY_OPS: Array<MongooseQueryMiddleware> = [
  "find",
  "findOne",
  "findOneAndUpdate",
  "findOneAndDelete",
  "updateOne",
  "updateMany",
  "deleteOne",
  "deleteMany",
  "countDocuments",
];

/** Operations that stop at the first matching document. */
const SINGLE_DOC_OPS = new Set([
  "findOne",
  "findOneAndUpdate",
  "findOneAndDelete",
  "updateOne",
  "deleteOne",
]);

// ---------------------------------------------------------------------------
// Pre/post state — WeakMap keyed on the Query instance
// ---------------------------------------------------------------------------

const timers = new WeakMap<object, number>();

/** Queries added here via .skipLens() will bypass lens analysis entirely. */
export const skippedQueries = new WeakSet<object>();

// ---------------------------------------------------------------------------
// Shared deps interface
// ---------------------------------------------------------------------------

export interface MiddlewareDeps {
  config: ResolvedLensConfig;
  dedup: DeduplicationCache;
  breaker: CircuitBreaker;
  queue: ExplainQueue;
  indexes: IndexCache;
  dispatch: (report: LensReport) => Promise<void>;
}

/**
 * Runtime shape of a Mongoose Query — avoids fighting the 7-generic Query<...> type.
 */
export interface QueryShape {
  getQuery(): Record<string, unknown>;
  getOptions(): Record<string, unknown>;
  projection(): Record<string, unknown> | undefined | null;
  model: {
    modelName: string;
    collection: {
      collectionName: string;
      find(filter: unknown, options?: unknown): { explain(v: string): Promise<unknown> };
      indexes(): Promise<Array<{ name?: unknown; key?: unknown }>>;
    };
  };
  op?: string;
}

/**
 * Explain the query on the native collection — bypasses Mongoose middleware
 * (no infinite loop) and keeps the options that change the plan or the
 * number of documents examined.
 *
 * shortcut: writes and countDocuments are explained as the equivalent find
 * (same filter → same plan selection and docs examined; the write itself is
 * not costed). Upgrade to the `explain` command if write cost matters.
 */
export function explainQuery(query: QueryShape): Promise<unknown> {
  const o = query.getOptions();
  const op = query.op ?? "find";
  const options = {
    sort: o.sort,
    skip: o.skip,
    limit: SINGLE_DOC_OPS.has(op) ? 1 : o.limit,
    projection: query.projection() ?? undefined,
    hint: o.hint,
    collation: o.collation,
  };
  return query.model.collection.find(query.getQuery(), options).explain("executionStats");
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerQueryMiddleware(schema: Schema, deps: MiddlewareDeps): void {
  const { config, dedup, breaker, queue, indexes, dispatch } = deps;

  schema.pre(QUERY_OPS, function (this: QueryShape) {
    timers.set(this, Date.now());
  });

  schema.post(QUERY_OPS, async function (this: QueryShape, _result: unknown) {
    if (skippedQueries.has(this)) {
      skippedQueries.delete(this);
      return;
    }
    const start = timers.get(this);
    timers.delete(this);
    if (start === undefined) return;

    const executionTimeMs = Date.now() - start;

    // Fast-path: bail before any allocation if time threshold is not exceeded.
    if (executionTimeMs < config.thresholds.executionTimeMs) return;

    const filter = this.getQuery();
    const sort = this.getOptions().sort as Record<string, unknown> | undefined;
    const { model } = this;
    const operation = this.op ?? "unknown";

    const key = buildDedupeKey(model.modelName, filter, sort);
    if (!shouldExplain(key, config, dedup, breaker)) return;

    queue.enqueue(async () => {
      try {
        const [rawExplain, collectionIndexes] = await Promise.all([
          explainQuery(this),
          indexes.get(model.collection),
        ]);
        const report = analyzeExplain(
          rawExplain,
          {
            model: model.modelName,
            collectionName: model.collection.collectionName,
            operation,
            filter,
            sort,
            executionTimeMs,
            indexes: collectionIndexes,
          },
          config,
          true,
        );
        if (report) await dispatch(report);
      } catch (err) {
        // Explain errors must never surface to the application.
        process.stderr.write(
          `[mongoose-lens] explain error on ${model.modelName}.${operation}: ${String(err)}\n`,
        );
      }
    });
  });
}
