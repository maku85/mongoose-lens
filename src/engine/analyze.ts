import type { ResolvedLensConfig } from "../types/config.types.js";
import type { LensReport } from "../types/report.types.js";
import { buildAdvice } from "./advisor.js";
import { buildReport, isInefficient } from "./analyzer.js";
import { normalizeExplain } from "./explain.js";

export interface AnalyzeContext {
  model: string;
  collectionName: string;
  operation: string;
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
  /** Measured wall-clock time. Omit to use MongoDB's own explain timing. */
  executionTimeMs?: number;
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
    config.advice !== "human",
  );
  const { stats } = explain;
  if (gate && !isInefficient(stats.totalDocsExamined, stats.nReturned, config.thresholds)) {
    return null;
  }

  const executionTimeMs = ctx.executionTimeMs ?? stats.executionTimeMillis;
  const base = { ...ctx, executionTimeMs, explain, config };
  return buildReport({ ...base, advice: buildAdvice(base) });
}
