import type { LensReport } from "./report.types.js";

// ---------------------------------------------------------------------------
// Threshold config
// ---------------------------------------------------------------------------

/**
 * A query slower than `executionTimeMs` is explained; it is reported only if
 * the explain also shows `docsExamined` OR `ratio` at or above its threshold.
 * Severity is `critical` when any metric reaches 5× its threshold.
 */
export interface ThresholdConfig {
  /** Wall-clock milliseconds that trigger an explain. Default: 200. */
  executionTimeMs?: number;
  /** Total docs examined that make a slow query reportable. Default: 1000. */
  docsExamined?: number;
  /** docsExamined / docsReturned that makes a slow query reportable. Default: 10. */
  ratio?: number;
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

export interface SamplingConfig {
  /** Share of slow queries that get explained, 0.0–1.0. Lower it on busy services. Default: 1.0. */
  rate?: number;
}

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

export interface CircuitBreakerConfig {
  /** Max explain calls allowed within windowMs. Default: 10. */
  maxExplainsPerWindow?: number;
  /** Window duration in ms. Default: 10_000. */
  windowMs?: number;
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

export interface DeduplicationConfig {
  /**
   * Skip explain for queries with the same shape — model, field names,
   * operators and sort; values ignored — seen within this window, per
   * process. Default: 60_000.
   */
  windowMs?: number;
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

export interface ConsoleTransportConfig {
  type: "console";
}

export interface JsonTransportConfig {
  type: "json";
  /** File path for the .jsonl output. */
  path: string;
}

export interface CustomTransportConfig {
  type: "custom";
  handler: (report: LensReport) => void | Promise<void>;
}

export type TransportConfig = ConsoleTransportConfig | JsonTransportConfig | CustomTransportConfig;

// ---------------------------------------------------------------------------
// Advice mode
// ---------------------------------------------------------------------------

export type AdviceMode = "human" | "raw" | "both";

// ---------------------------------------------------------------------------
// Top-level plugin config
// ---------------------------------------------------------------------------

export interface LensConfig {
  thresholds?: ThresholdConfig;
  sampling?: SamplingConfig;
  circuitBreaker?: CircuitBreakerConfig;
  deduplication?: DeduplicationConfig;
  /** Max parallel explain calls. Default: 2. */
  explainConcurrency?: number;
  transport?: Array<TransportConfig>;
  /**
   * Controls verbosity of the advice block and raw field. Default: 'human'.
   * 'raw' and 'both' need `redact: false`: raw is omitted while redacting.
   */
  advice?: AdviceMode;
  /**
   * Replace every value in `report.filter` with "?" (fields, operators and
   * sort are kept) and omit `report.raw`, which repeats the values in many
   * places. Applies to every transport and to `.lens()`. Default: true.
   */
  redact?: boolean;
}

// ---------------------------------------------------------------------------
// Resolved (all fields defined) — used internally after merging defaults
// ---------------------------------------------------------------------------

export interface ResolvedLensConfig {
  thresholds: Required<ThresholdConfig>;
  sampling: Required<SamplingConfig>;
  circuitBreaker: Required<CircuitBreakerConfig>;
  deduplication: Required<DeduplicationConfig>;
  explainConcurrency: number;
  transport: Array<TransportConfig>;
  advice: AdviceMode;
  redact: boolean;
}
