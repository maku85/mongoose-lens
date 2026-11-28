import type {
  MongoExecutionStage,
  MongoExplainDocument,
  NormalizedExplain,
  QueryStage,
} from "../types/explain.types.js";

// ---------------------------------------------------------------------------
// Stage priority — higher index = higher severity; COLLSCAN wins.
// ---------------------------------------------------------------------------

const STAGE_PRIORITY: Record<string, number> = {
  UNKNOWN: 0,
  IXSCAN: 1,
  FETCH: 2,
  SORT: 3,
  COLLSCAN: 4,
};

function stageRank(stage: string): number {
  return STAGE_PRIORITY[stage] ?? 0;
}

/**
 * Walk the execution stage tree recursively, returning the highest-severity
 * stage found. COLLSCAN anywhere in the tree dominates.
 */
function findDominantStage(node: MongoExecutionStage | undefined): QueryStage {
  if (!node) return "UNKNOWN";

  let best = node.stage ?? "UNKNOWN";

  if (node.inputStage) {
    const child = findDominantStage(node.inputStage);
    if (stageRank(child) > stageRank(best)) best = child;
  }

  const children = [
    ...(node.inputStages ?? []),
    ...(node.shards ?? []).map((s) => s.executionStages),
  ];
  for (const child of children) {
    const s = findDominantStage(child);
    if (stageRank(s) > stageRank(best)) best = s;
  }

  const known: Array<QueryStage> = ["COLLSCAN", "IXSCAN", "FETCH", "SORT"];
  return (known as Array<string>).includes(best) ? (best as QueryStage) : "UNKNOWN";
}

// ---------------------------------------------------------------------------
// Sharded cluster support — merge stats across shards
// ---------------------------------------------------------------------------

interface RawStats {
  nReturned: number;
  totalDocsExamined: number;
  executionTimeMillis: number;
  executionStages?: MongoExecutionStage;
}

function mergeShardStats(shards: Array<RawStats | undefined>): RawStats {
  let nReturned = 0;
  let totalDocsExamined = 0;
  let executionTimeMillis = 0;
  let dominantStageNode: MongoExecutionStage | undefined;
  let bestRank = -1;

  for (const s of shards) {
    if (!s) continue;
    nReturned += s.nReturned ?? 0;
    totalDocsExamined += s.totalDocsExamined ?? 0;
    // wall-clock time: take the slowest shard
    if ((s.executionTimeMillis ?? 0) > executionTimeMillis) {
      executionTimeMillis = s.executionTimeMillis ?? 0;
    }
    const stage = s.executionStages;
    if (stage) {
      const rank = stageRank(findDominantStage(stage));
      if (rank > bestRank) {
        bestRank = rank;
        dominantStageNode = stage;
      }
    }
  }

  return { nReturned, totalDocsExamined, executionTimeMillis, executionStages: dominantStageNode };
}

/** Find the execution stats in any of the explain layouts MongoDB returns. */
function extractStats(doc: MongoExplainDocument): RawStats | undefined {
  const byShard = doc.executionStatsByShardName;
  if (byShard && Object.keys(byShard).length > 0) {
    return mergeShardStats(Object.values(byShard).map((s) => s.executionStats as RawStats));
  }
  if (doc.executionStats) return doc.executionStats as RawStats;
  const cursorStats = doc.stages?.[0]?.$cursor?.executionStats;
  if (cursorStats) return cursorStats as RawStats;
  if (doc.shards && Object.keys(doc.shards).length > 0) {
    return mergeShardStats(Object.values(doc.shards).map(extractStats));
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Normalise a raw MongoDB explain document into the subset we care about.
 *
 * Handles:
 *  - Standard standalone/replica-set format  (executionStats)
 *  - Sharded format  (executionStatsByShardName)
 *  - Aggregate with non-pushed-down stages  (stages[0].$cursor.executionStats)
 *  - Sharded aggregate  (shards.<name>, each in any of the layouts above)
 *  - Sharded find  (SHARD_MERGE with shards[].executionStages)
 *  - Missing fields  (returns safe zeros + UNKNOWN)
 */
export function normalizeExplain(
  doc: MongoExplainDocument,
  includeRaw: boolean,
): NormalizedExplain {
  const raw = extractStats(doc) ?? { nReturned: 0, totalDocsExamined: 0, executionTimeMillis: 0 };

  // SBE (MongoDB 7+ for pushed-down $group/$lookup) reports lowercase engine
  // stages (scan, filter, group …) in executionStages; the winning plan keeps
  // the classic names (COLLSCAN, IXSCAN …), so fall back to it.
  let dominantStage = findDominantStage(raw.executionStages);
  if (dominantStage === "UNKNOWN") {
    const plan =
      doc.queryPlanner?.winningPlan ?? doc.stages?.[0]?.$cursor?.queryPlanner?.winningPlan;
    dominantStage = findDominantStage(plan?.queryPlan ?? plan);
  }

  return {
    stats: {
      nReturned: raw.nReturned ?? 0,
      totalDocsExamined: raw.totalDocsExamined ?? 0,
      executionTimeMillis: raw.executionTimeMillis ?? 0,
    },
    dominantStage,
    ...(includeRaw ? { raw: doc as Record<string, unknown> } : {}),
  };
}
