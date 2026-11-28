/** Normalized subset of MongoDB explain('executionStats') output. */
export interface ExplainExecutionStats {
  nReturned: number;
  totalDocsExamined: number;
  executionTimeMillis: number;
}

/** Dominant query stage extracted from the explain tree. */
export type QueryStage = "COLLSCAN" | "IXSCAN" | "FETCH" | "SORT" | "UNKNOWN";

/** Normalized explain result produced by the explain engine. */
export interface NormalizedExplain {
  stats: ExplainExecutionStats;
  dominantStage: QueryStage;
  /** Full raw explain document, present only when advice === 'raw' | 'both'. */
  raw?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Raw MongoDB explain shapes (partial — only fields we need)
// ---------------------------------------------------------------------------

export interface MongoExecutionStage {
  stage?: string;
  inputStage?: MongoExecutionStage;
  inputStages?: Array<MongoExecutionStage>;
  /** Sharded find: SHARD_MERGE lists each shard's own stage tree here. */
  shards?: Array<{ executionStages?: MongoExecutionStage }>;
}

export interface MongoExecutionStats {
  nReturned: number;
  totalDocsExamined: number;
  executionTimeMillis: number;
  executionStages?: MongoExecutionStage;
}

export interface MongoQueryPlanner {
  /** Classic engine: the plan tree. SBE: wraps it in `queryPlan`. */
  winningPlan?: MongoExecutionStage & { queryPlan?: MongoExecutionStage };
}

/** Minimal shape of the document returned by explain('executionStats'). */
export interface MongoExplainDocument {
  executionStats?: MongoExecutionStats;
  /** Sharded clusters nest stats here. */
  executionStatsByShardName?: Record<string, { executionStats?: MongoExecutionStats }>;
  /**
   * Aggregate whose pipeline is not fully pushed into the query layer: the
   * collection access is reported by the first stage's $cursor.
   */
  stages?: Array<{
    $cursor?: { queryPlanner?: MongoQueryPlanner; executionStats?: MongoExecutionStats };
  }>;
  /** Chosen plan with classic stage names, even when execution used SBE. */
  queryPlanner?: MongoQueryPlanner;
  /** Sharded aggregate: one explain document per shard. */
  shards?: Record<string, MongoExplainDocument>;
}
