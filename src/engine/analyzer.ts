import type { ResolvedLensConfig } from "../types/config.types.js";
import type { NormalizedExplain } from "../types/explain.types.js";
import type { LensReport, Severity } from "../types/report.types.js";
import type { AdviceBlock } from "../types/report.types.js";

// ---------------------------------------------------------------------------
// Threshold evaluation
// ---------------------------------------------------------------------------

export interface QueryMetrics {
  executionTimeMs: number;
  docsExamined: number;
  docsReturned: number;
}

/**
 * Post-explain gate: the query already passed the time threshold, so report it
 * only if it also did too much work. A slow query that examined few documents
 * at a healthy ratio (lock wait, network, big payload) has no index problem.
 */
export function isInefficient(
  docsExamined: number,
  docsReturned: number,
  thresholds: ResolvedLensConfig["thresholds"],
): boolean {
  return (
    docsExamined >= thresholds.docsExamined ||
    computeRatio(docsExamined, docsReturned) >= thresholds.ratio
  );
}

export function computeRatio(docsExamined: number, docsReturned: number): number {
  if (docsReturned === 0) return docsExamined === 0 ? 1 : Number.POSITIVE_INFINITY;
  return docsExamined / docsReturned;
}

function determineSeverity(
  metrics: QueryMetrics,
  thresholds: ResolvedLensConfig["thresholds"],
): Severity {
  const ratio = computeRatio(metrics.docsExamined, metrics.docsReturned);

  const critical =
    metrics.executionTimeMs >= thresholds.executionTimeMs * 5 ||
    metrics.docsExamined >= thresholds.docsExamined * 5 ||
    ratio >= thresholds.ratio * 5;

  return critical ? "critical" : "warning";
}

// ---------------------------------------------------------------------------
// Report assembly
// ---------------------------------------------------------------------------

export interface ReportInput {
  model: string;
  operation: string;
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
  executionTimeMs: number;
  explain: NormalizedExplain;
  advice: AdviceBlock;
  config: ResolvedLensConfig;
}

export function buildReport(input: ReportInput): LensReport {
  const { stats, dominantStage, raw } = input.explain;

  const metrics: QueryMetrics = {
    executionTimeMs: input.executionTimeMs,
    docsExamined: stats.totalDocsExamined,
    docsReturned: stats.nReturned,
  };

  const includeRaw = input.config.advice === "raw" || input.config.advice === "both";

  return {
    timestamp: new Date().toISOString(),
    model: input.model,
    operation: input.operation,
    executionTimeMs: input.executionTimeMs,
    docsExamined: stats.totalDocsExamined,
    docsReturned: stats.nReturned,
    ratio: computeRatio(stats.totalDocsExamined, stats.nReturned),
    stage: dominantStage,
    severity: determineSeverity(metrics, input.config.thresholds),
    filter: input.filter,
    ...(input.sort ? { sort: input.sort } : {}),
    advice: input.advice,
    ...(includeRaw && raw ? { raw } : {}),
  };
}
