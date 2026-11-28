import type { ResolvedLensConfig } from "../types/config.types.js";
import type { ExistingIndex, LensReport } from "../types/report.types.js";
import { buildAdvice } from "./advisor.js";
import { buildReport, isInefficient } from "./analyzer.js";
import { normalizeExplain } from "./explain.js";
import { queryShape } from "./sampler.js";

export interface AnalyzeContext {
  model: string;
  collectionName: string;
  operation: string;
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
  /** Measured wall-clock time. Omit to use MongoDB's own explain timing. */
  executionTimeMs?: number;
  /** Indexes on the collection, when they could be read. */
  indexes?: Array<ExistingIndex>;
}

/**
 * Turn a raw explain document into a LensReport.
 * With `gate` set, returns null when the query is not inefficient enough to
 * report (see isInefficient). `.lens()` passes gate=false: always report.
 */
export function analyzeExplain(
  rawExplain: unknown,
  ctx: AnalyzeContext,
  config: ResolvedLensConfig,
  gate: boolean,
): LensReport | null {
  const explain = normalizeExplain(
    rawExplain as Parameters<typeof normalizeExplain>[0],
    // raw repeats filter values in parsedQuery, indexBounds, command …
    config.advice !== "human" && !config.redact,
  );
  const { stats } = explain;
  if (gate && !isInefficient(stats.totalDocsExamined, stats.nReturned, config.thresholds)) {
    return null;
  }

  const executionTimeMs = ctx.executionTimeMs ?? stats.executionTimeMillis;
  const base = { ...ctx, executionTimeMs, explain, config };
  // Advice needs the real filter (operators); only the report is masked.
  const advice = buildAdvice(base);
  const filter = config.redact ? (queryShape(ctx.filter) as Record<string, unknown>) : ctx.filter;
  return buildReport({ ...base, filter, advice });
}
