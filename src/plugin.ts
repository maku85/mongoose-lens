import type { Schema } from "mongoose";
import { analyzeExplain } from "./engine/analyze.js";
import { IndexCache } from "./engine/indexes.js";
import { CircuitBreaker, DeduplicationCache, ExplainQueue } from "./engine/sampler.js";
import { registerAggregateMiddleware } from "./middleware/aggregate.middleware.js";
import {
  type QueryShape,
  explainQuery,
  registerQueryMiddleware,
  skippedQueries,
} from "./middleware/query.middleware.js";
import { createTransports, dispatch } from "./transports/dispatch.js";
import type { LensConfig, ResolvedLensConfig } from "./types/config.types.js";
import type { LensReport } from "./types/report.types.js";

// ---------------------------------------------------------------------------
// Default configuration
// ---------------------------------------------------------------------------

const DEFAULTS: ResolvedLensConfig = {
  thresholds: { executionTimeMs: 200, docsExamined: 1000, ratio: 10 },
  sampling: { rate: 1.0 },
  circuitBreaker: { maxExplainsPerWindow: 10, windowMs: 10_000 },
  deduplication: { windowMs: 60_000 },
  explainConcurrency: 2,
  transport: [{ type: "console" }],
  advice: "human",
  redact: true,
};

function resolveConfig(user: LensConfig): ResolvedLensConfig {
  return {
    thresholds: { ...DEFAULTS.thresholds, ...user.thresholds },
    sampling: { ...DEFAULTS.sampling, ...user.sampling },
    circuitBreaker: { ...DEFAULTS.circuitBreaker, ...user.circuitBreaker },
    deduplication: { ...DEFAULTS.deduplication, ...user.deduplication },
    explainConcurrency: user.explainConcurrency ?? DEFAULTS.explainConcurrency,
    transport: user.transport ?? DEFAULTS.transport,
    advice: user.advice ?? DEFAULTS.advice,
    redact: user.redact ?? DEFAULTS.redact,
  };
}

// ---------------------------------------------------------------------------
// .lens() helper — on-demand explain without automatic gates
// ---------------------------------------------------------------------------

/**
 * Run explain on the native collection for the given query and return a
 * LensReport.  `executionTimeMs` is taken from MongoDB's own
 * `executionStats.executionTimeMillis` — so the query is NOT executed twice
 * and the Mongoose middleware hooks are never re-triggered.
 */
async function runLensOnQuery(
  query: QueryShape,
  config: ResolvedLensConfig,
  indexes: IndexCache,
): Promise<LensReport> {
  const { model } = query;
  const [rawExplain, collectionIndexes] = await Promise.all([
    explainQuery(query),
    indexes.get(model.collection),
  ]);
  // gate=false: .lens() always reports; timing comes from MongoDB's explain run.
  return analyzeExplain(
    rawExplain,
    {
      model: model.modelName,
      collectionName: model.collection.collectionName,
      operation: query.op ?? "find",
      filter: query.getQuery(),
      sort: query.getOptions().sort as Record<string, unknown> | undefined,
      indexes: collectionIndexes,
    },
    config,
    false,
  ) as LensReport;
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

/**
 * Returns a Mongoose schema plugin that:
 *  - intercepts slow queries via pre/post hooks
 *  - analyses them with explain() asynchronously (non-blocking)
 *  - emits LensReport objects to the configured transports
 *  - adds a `.lens()` query helper for on-demand analysis
 *
 * @example
 * mongoose.plugin(mongooseLens({ thresholds: { executionTimeMs: 100 } }))
 */
export function mongooseLens(userConfig: LensConfig = {}): (schema: Schema) => void {
  const config = resolveConfig(userConfig);
  const transports = createTransports(config.transport);
  const dedup = new DeduplicationCache(config.deduplication);
  const breaker = new CircuitBreaker(config.circuitBreaker);
  const queue = new ExplainQueue(config.explainConcurrency);
  const indexes = new IndexCache();

  const dispatchFn = (report: LensReport): Promise<void> => dispatch(report, transports);

  return function lensPlugin(schema: Schema): void {
    const deps = { config, dedup, breaker, queue, indexes, dispatch: dispatchFn };

    registerQueryMiddleware(schema, deps);
    registerAggregateMiddleware(schema, deps);

    // .lens() — on-demand explain; bypasses all automatic gates.
    // .skipLens() — opt-out: marks this query instance so the post-hook skips it.
    // Cast schema.query to any: Mongoose types it as {} which doesn't allow
    // adding arbitrary helper methods without a full generic chain.
    const q = schema.query as Record<string, unknown>;

    q.lens = function (this: QueryShape): Promise<LensReport> {
      return runLensOnQuery(this, config, indexes);
    };

    q.skipLens = function (this: object): object {
      skippedQueries.add(this);
      return this;
    };
  };
}
