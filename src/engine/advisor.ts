import type { ResolvedLensConfig } from "../types/config.types.js";
import type { NormalizedExplain, QueryStage } from "../types/explain.types.js";
import type {
  AdviceBlock,
  ExistingIndex,
  ExistingIndexMatch,
  IndexKeyType,
} from "../types/report.types.js";
import {
  buildIndexCommand,
  buildIndexSpec,
  categorizeFilterFields,
  matchExistingIndex,
} from "../utils/index-suggester.js";
import { computeRatio } from "./analyzer.js";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface AdvisorInput {
  model: string;
  collectionName: string;
  operation: string;
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
  explain: NormalizedExplain;
  executionTimeMs: number;
  config: ResolvedLensConfig;
  /** Indexes on the collection; omitted when they could not be read. */
  indexes?: Array<ExistingIndex>;
}

/**
 * Produce an AdviceBlock for a slow query.
 *
 * When config.advice === 'raw' the text fields are left empty — the caller
 * will include the full explain document in LensReport.raw instead.
 */
export function buildAdvice(input: AdvisorInput): AdviceBlock {
  const { stats, dominantStage } = input.explain;
  const ratio = computeRatio(stats.totalDocsExamined, stats.nReturned);

  const filterFields = categorizeFilterFields(input.filter);
  const suggestedIndex = buildIndexSpec(filterFields, input.sort);
  const existingIndex =
    suggestedIndex && input.indexes
      ? matchExistingIndex(
          suggestedIndex,
          input.indexes,
          filterFields.filter((f) => f.category === "equality").map((f) => f.field),
        )
      : null;
  // Nothing to create when an existing index already serves the suggestion.
  const indexCommand =
    suggestedIndex && existingIndex?.relation !== "covers"
      ? buildIndexCommand(input.collectionName, suggestedIndex)
      : null;

  if (input.config.advice === "raw") {
    // Human text is suppressed — report will carry the raw explain instead.
    return { summary: "", suggestedIndex, existingIndex, indexCommand, details: "" };
  }

  const summary = buildSummary(input.model, input.operation, dominantStage);
  const details = buildDetails({
    model: input.model,
    operation: input.operation,
    stage: dominantStage,
    docsExamined: stats.totalDocsExamined,
    docsReturned: stats.nReturned,
    ratio,
    executionTimeMs: input.executionTimeMs,
    filter: input.filter,
    sort: input.sort,
    suggestedIndex,
    existingIndex,
  });

  return { summary, suggestedIndex, existingIndex, indexCommand, details };
}

// ---------------------------------------------------------------------------
// Message builders
// ---------------------------------------------------------------------------

function buildSummary(model: string, operation: string, stage: QueryStage): string {
  switch (stage) {
    case "COLLSCAN":
      return `Full collection scan on ${model}.${operation} — no index covers this filter.`;
    case "SORT":
      return `Blocking in-memory sort on ${model}.${operation} — sort fields are not indexed.`;
    case "FETCH":
      return `High document fetch ratio on ${model}.${operation} — index is not selective enough.`;
    case "IXSCAN":
      return `Inefficient index scan on ${model}.${operation} — too many documents examined.`;
    default:
      return `Slow query on ${model}.${operation} — performance threshold exceeded.`;
  }
}

interface DetailsInput {
  model: string;
  operation: string;
  stage: QueryStage;
  docsExamined: number;
  docsReturned: number;
  ratio: number;
  executionTimeMs: number;
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
  suggestedIndex: Record<string, IndexKeyType> | null;
  existingIndex: ExistingIndexMatch | null;
}

function buildDetails(d: DetailsInput): string {
  const ratioStr = Number.isFinite(d.ratio) ? `${d.ratio.toFixed(1)}:1` : "∞ (0 docs returned)";

  const statsLine =
    `Examined ${d.docsExamined.toLocaleString()} docs, ` +
    `returned ${d.docsReturned.toLocaleString()} (ratio ${ratioStr}), ` +
    `took ${d.executionTimeMs}ms.`;

  const stageAdvice = stageDetails(d.stage, d.filter, d.sort);

  const indexLine = indexAdvice(d);

  const orLine =
    "$or" in d.filter
      ? "Each $or clause is planned separately and needs its own index — $or clauses are not part of this suggestion."
      : "";

  return [statsLine, stageAdvice, indexLine, orLine].filter(Boolean).join(" ");
}

function indexAdvice(d: DetailsInput): string {
  if (!d.suggestedIndex) {
    return "No index can be suggested — the filter is empty or covers no indexable fields.";
  }
  const spec = JSON.stringify(d.suggestedIndex);
  const existing = d.existingIndex;
  if (existing?.relation === "covers") {
    const name = `${existing.name} ${JSON.stringify(existing.key)}`;
    return d.stage === "COLLSCAN"
      ? `Index ${name} already covers ${spec}, but MongoDB did not use it: check collation, partial filter expression or hints.`
      : `Index ${name} already covers ${spec} and is used: a new index will not help. The filter is not selective enough — narrow it, or project only indexed fields for a covered query.`;
  }
  const esr = `Suggested index follows the ESR rule (Equality → Sort → Range): ${spec}.`;
  return existing?.relation === "prefix"
    ? `${esr} It extends existing index ${existing.name} ${JSON.stringify(existing.key)}, which becomes redundant once the new one is built (check it is not unique, partial or used in hints before dropping it).`
    : esr;
}

function stageDetails(
  stage: QueryStage,
  filter: Record<string, unknown>,
  sort?: Record<string, unknown>,
): string {
  const filterKeys = Object.keys(filter).filter((k) => !k.startsWith("$"));

  switch (stage) {
    case "COLLSCAN":
      return filterKeys.length > 0
        ? `MongoDB scanned every document because no index covers {${filterKeys.join(", ")}}. Performance will degrade linearly with collection growth.`
        : "MongoDB scanned every document (empty filter or $or without a covering index).";

    case "SORT":
      return sort
        ? `MongoDB performed a blocking in-memory sort on {${Object.keys(sort).join(", ")}}. Adding these fields to the index avoids the sort stage.`
        : "MongoDB performed a blocking in-memory sort. Include sort fields in the suggested index.";

    case "FETCH":
      return (
        "The index returned many candidate document IDs that were then fetched and rejected by the filter. " +
        "A more selective index (or a covered query) would reduce random I/O."
      );

    case "IXSCAN":
      return (
        "An index was used but it examined far more keys than documents returned. " +
        "Consider a more selective compound index that matches your filter and sort."
      );

    default:
      return "Review the raw explain output to identify the bottleneck.";
  }
}
