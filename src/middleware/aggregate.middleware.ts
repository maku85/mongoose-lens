import type { Aggregate, Model, Schema } from "mongoose";
import { analyzeExplain } from "../engine/analyze.js";
import { buildDedupeKey, shouldExplain } from "../engine/sampler.js";
import type { MiddlewareDeps } from "./query.middleware.js";

// ---------------------------------------------------------------------------
// Helpers — extract useful fields from the aggregate pipeline
// ---------------------------------------------------------------------------

type PipelineStage = Record<string, unknown>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Returns the first $match and $sort among the leading stages of the pipeline.
 * Only those run against the collection itself and can use an index: after
 * $group, $lookup, $project … field names no longer map to collection fields.
 */
export function extractLeadingMatchSort(pipeline: Array<PipelineStage>): {
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
} {
  let filter: Record<string, unknown> | undefined;
  let sort: Record<string, unknown> | undefined;
  for (const stage of pipeline) {
    if ("$match" in stage && isPlainObject(stage.$match)) {
      filter ??= stage.$match;
    } else if ("$sort" in stage && isPlainObject(stage.$sort)) {
      sort ??= stage.$sort;
    } else {
      break;
    }
  }
  return { filter: filter ?? {}, sort };
}

// ---------------------------------------------------------------------------
// WeakMap timer — keyed on Aggregate instance
// ---------------------------------------------------------------------------

const timers = new WeakMap<object, number>();

type AnyAggregate = Aggregate<Array<unknown>>;

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export function registerAggregateMiddleware(schema: Schema, deps: MiddlewareDeps): void {
  const { config, dedup, breaker, queue, indexes, dispatch } = deps;

  schema.pre("aggregate", function (this: AnyAggregate) {
    timers.set(this, Date.now());
  });

  schema.post("aggregate", async function (this: AnyAggregate, _result: unknown) {
    const start = timers.get(this);
    timers.delete(this);
    if (start === undefined) return;

    const executionTimeMs = Date.now() - start;
    if (executionTimeMs < config.thresholds.executionTimeMs) return;

    const pipeline = this.pipeline() as unknown as Array<PipelineStage>;
    const { filter, sort } = extractLeadingMatchSort(pipeline);

    // Aggregate.model is a getter/setter *method* in Mongoose 8, not a property.
    // Schema middleware only runs for Model.aggregate(), so it is always set.
    const model = this.model() as Model<unknown>;
    const modelName = model.modelName;

    // Key on the whole pipeline shape: same $match, different stages ≠ same query.
    const key = buildDedupeKey(modelName, pipeline);
    if (!shouldExplain(key, config, dedup, breaker)) return;

    queue.enqueue(async () => {
      try {
        // Run explain on the raw aggregate cursor — bypasses Mongoose middleware.
        const [rawExplain, collectionIndexes] = await Promise.all([
          model.collection.aggregate(pipeline).explain("executionStats"),
          indexes.get(model.collection),
        ]);
        const report = analyzeExplain(
          rawExplain,
          {
            model: modelName,
            collectionName: model.collection.collectionName,
            operation: "aggregate",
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
          `[mongoose-lens] explain error on ${modelName}.aggregate: ${String(err)}\n`,
        );
      }
    });
  });
}
