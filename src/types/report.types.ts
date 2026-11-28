import type { QueryStage } from "./explain.types.js";

export type Severity = "warning" | "critical";

/** Index key: 1 / -1 for B-tree keys, "2dsphere" / "2d" for geospatial keys. */
export type IndexKeyType = 1 | -1 | "2dsphere" | "2d";

/** An index that already exists on the collection, as read by listIndexes. */
export interface ExistingIndex {
  name: string;
  key: Record<string, IndexKeyType>;
}

/**
 * How an existing index relates to the suggested one:
 * - "covers": it already serves the suggestion (same keys, or the suggestion is
 *   its prefix, directions equal or all reversed) — nothing to create.
 * - "prefix": it is a prefix of the suggestion — the new index extends it.
 */
export interface ExistingIndexMatch extends ExistingIndex {
  relation: "covers" | "prefix";
}

export interface AdviceBlock {
  summary: string;
  suggestedIndex: Record<string, IndexKeyType> | null;
  /** Null when no existing index relates to the suggestion (or indexes could not be read). */
  existingIndex: ExistingIndexMatch | null;
  /** Ready-to-run db.collection.createIndex(...) shell command. */
  indexCommand: string | null;
  details: string;
}

export interface LensReport {
  timestamp: string;
  model: string;
  operation: string;
  executionTimeMs: number;
  docsExamined: number;
  docsReturned: number;
  /** docsExamined / docsReturned (Infinity when docsReturned === 0). */
  ratio: number;
  stage: QueryStage;
  severity: Severity;
  /** Query filter; every value is "?" unless LensConfig.redact is false. */
  filter: Record<string, unknown>;
  sort?: Record<string, unknown>;
  advice: AdviceBlock;
  /** Full explain output — only when LensConfig.advice is 'raw' | 'both' and redact is false. */
  raw?: object;
}
