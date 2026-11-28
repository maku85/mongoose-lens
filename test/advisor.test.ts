import { describe, expect, it } from "vitest";
import { buildAdvice } from "../src/engine/advisor";
import { normalizeExplain } from "../src/engine/explain";
import type { ResolvedLensConfig } from "../src/types/config.types";
import type { MongoExplainDocument } from "../src/types/explain.types";
import {
  buildIndexSpec,
  categorizeFilterFields,
  matchExistingIndex,
} from "../src/utils/index-suggester";

import collscan from "./fixtures/collscan.json";
import ixscanHighRatio from "./fixtures/ixscan-high-ratio.json";
import sortIxscan from "./fixtures/sort-ixscan.json";

const BASE_CONFIG: ResolvedLensConfig = {
  thresholds: { executionTimeMs: 200, docsExamined: 1000, ratio: 10 },
  sampling: { rate: 1 },
  circuitBreaker: { maxExplainsPerWindow: 10, windowMs: 10_000 },
  deduplication: { windowMs: 60_000 },
  explainConcurrency: 2,
  transport: [],
  advice: "human",
  redact: false,
};

// ---------------------------------------------------------------------------
// categorizeFilterFields
// ---------------------------------------------------------------------------

describe("categorizeFilterFields", () => {
  it("classifies scalar values as equality", () => {
    const fields = categorizeFilterFields({ status: "active", role: "admin" });
    expect(fields).toEqual([
      { field: "status", category: "equality" },
      { field: "role", category: "equality" },
    ]);
  });

  it("classifies $gte / $lte objects as range", () => {
    const fields = categorizeFilterFields({
      createdAt: { $gte: new Date("2024-01-01") },
    });
    expect(fields).toEqual([{ field: "createdAt", category: "range" }]);
  });

  it("classifies $in as range", () => {
    const fields = categorizeFilterFields({ status: { $in: ["a", "b"] } });
    expect(fields).toEqual([{ field: "status", category: "range" }]);
  });

  it("puts equality before range in the output", () => {
    const fields = categorizeFilterFields({
      age: { $gte: 18 },
      status: "active",
    });
    expect(fields[0]).toEqual({ field: "status", category: "equality" });
    expect(fields[1]).toEqual({ field: "age", category: "range" });
  });

  it("recurses into $and operator", () => {
    const fields = categorizeFilterFields({
      $and: [{ status: "active" }, { age: { $gte: 18 } }],
    });
    expect(fields).toContainEqual({ field: "status", category: "equality" });
    expect(fields).toContainEqual({ field: "age", category: "range" });
  });

  it("does not merge $or clauses into one index (each clause needs its own)", () => {
    const fields = categorizeFilterFields({
      region: "eu",
      $or: [{ status: "a" }, { age: { $gte: 18 } }],
    });
    expect(fields).toEqual([{ field: "region", category: "equality" }]);
  });

  it("deduplicates: first occurrence wins", () => {
    const fields = categorizeFilterFields({
      status: "active",
      $and: [{ status: { $in: ["inactive"] } }],
    });
    // 'status' first seen as equality → stays equality
    expect(fields).toEqual([{ field: "status", category: "equality" }]);
  });

  it("skips _id", () => {
    const fields = categorizeFilterFields({ _id: "abc", name: "Alice" });
    expect(fields).toEqual([{ field: "name", category: "equality" }]);
  });

  it("returns empty array for empty filter", () => {
    expect(categorizeFilterFields({})).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// buildIndexSpec — ESR rule
// ---------------------------------------------------------------------------

describe("buildIndexSpec", () => {
  it("returns null for empty filter and no sort", () => {
    expect(buildIndexSpec([])).toBeNull();
  });

  it("builds equality-only index, all ascending", () => {
    const fields = categorizeFilterFields({ status: "active", role: "user" });
    expect(buildIndexSpec(fields)).toEqual({ status: 1, role: 1 });
  });

  it("inserts sort fields between equality and range (ESR)", () => {
    const fields = categorizeFilterFields({
      status: "active",
      age: { $gte: 18 },
    });
    const spec = buildIndexSpec(fields, { createdAt: -1 });
    const keys = Object.keys(spec!);
    expect(keys.indexOf("status")).toBeLessThan(keys.indexOf("createdAt"));
    expect(keys.indexOf("createdAt")).toBeLessThan(keys.indexOf("age"));
    expect(spec).toEqual({ status: 1, createdAt: -1, age: 1 });
  });

  it("mirrors descending sort direction", () => {
    const fields = categorizeFilterFields({ status: "active" });
    const spec = buildIndexSpec(fields, { createdAt: -1 });
    expect(spec!.createdAt).toBe(-1);
  });

  it("gives range field -1 when sort on same field is descending", () => {
    const fields = categorizeFilterFields({ age: { $gte: 18 } });
    const spec = buildIndexSpec(fields, { age: -1 });
    // age appears as sort first (E→S→R), direction -1 from sort
    expect(spec!.age).toBe(-1);
  });

  it("range fields default to ascending when no sort", () => {
    const fields = categorizeFilterFields({ createdAt: { $gte: new Date() } });
    const spec = buildIndexSpec(fields);
    expect(spec!.createdAt).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// buildAdvice
// ---------------------------------------------------------------------------

describe("buildAdvice", () => {
  it("produces a non-empty summary and index command for COLLSCAN", () => {
    const explain = normalizeExplain(collscan as MongoExplainDocument, false);
    const advice = buildAdvice({
      model: "User",
      collectionName: "users",
      operation: "find",
      filter: { status: "active" },
      explain,
      executionTimeMs: 450,
      config: BASE_CONFIG,
    });

    expect(advice.summary).toContain("collection scan");
    expect(advice.suggestedIndex).toEqual({ status: 1 });
    expect(advice.indexCommand).toContain("createIndex");
    expect(advice.indexCommand).toContain('"status":1');
    expect(advice.details).toBeTruthy();
  });

  it("produces a SORT-specific summary for sort-over-ixscan stage", () => {
    const explain = normalizeExplain(sortIxscan as MongoExplainDocument, false);
    const advice = buildAdvice({
      model: "Order",
      collectionName: "orders",
      operation: "find",
      filter: { status: "pending" },
      sort: { createdAt: -1 },
      explain,
      executionTimeMs: 210,
      config: BASE_CONFIG,
    });

    expect(advice.summary).toContain("sort");
    // ESR: status (equality) → createdAt (sort)
    expect(advice.suggestedIndex).toMatchObject({ status: 1, createdAt: -1 });
  });

  it("returns null suggestedIndex for empty filter", () => {
    const explain = normalizeExplain(collscan as MongoExplainDocument, false);
    const advice = buildAdvice({
      model: "User",
      collectionName: "users",
      operation: "find",
      filter: {},
      explain,
      executionTimeMs: 450,
      config: BASE_CONFIG,
    });

    expect(advice.suggestedIndex).toBeNull();
    expect(advice.indexCommand).toBeNull();
  });

  it("returns empty text fields when advice mode is 'raw'", () => {
    const explain = normalizeExplain(collscan as MongoExplainDocument, false);
    const advice = buildAdvice({
      model: "User",
      collectionName: "users",
      operation: "find",
      filter: { status: "active" },
      explain,
      executionTimeMs: 450,
      config: { ...BASE_CONFIG, advice: "raw" },
    });

    expect(advice.summary).toBe("");
    expect(advice.details).toBe("");
    // but suggestedIndex is still computed
    expect(advice.suggestedIndex).toEqual({ status: 1 });
  });

  it("includes FETCH summary for high-ratio ixscan", () => {
    const explain = normalizeExplain(ixscanHighRatio as MongoExplainDocument, false);
    const advice = buildAdvice({
      model: "Product",
      collectionName: "products",
      operation: "find",
      filter: { category: "electronics" },
      explain,
      executionTimeMs: 320,
      config: BASE_CONFIG,
    });

    expect(advice.summary).toContain("fetch ratio");
    expect(advice.suggestedIndex).toEqual({ category: 1 });
  });
});

// ---------------------------------------------------------------------------
// Geospatial operators — index type depends on the query shape (verified on
// MongoDB 8.2: 2dsphere serves GeoJSON shapes, only 2d serves legacy shapes,
// and a 2d key must come first in a compound index)
// ---------------------------------------------------------------------------

describe("geospatial index advice", () => {
  const polygon = {
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [5, 0],
        [5, 5],
        [0, 0],
      ],
    ],
  };

  it("suggests 2dsphere for $geoWithin $geometry, after equality and sort", () => {
    const fields = categorizeFilterFields({
      status: "a",
      loc: { $geoWithin: { $geometry: polygon } },
    });
    const spec = buildIndexSpec(fields, { createdAt: -1 });
    expect(spec).toEqual({ status: 1, createdAt: -1, loc: "2dsphere" });
    expect(Object.keys(spec ?? {})).toEqual(["status", "createdAt", "loc"]);
  });

  it("suggests 2dsphere for $geoWithin $centerSphere and $geoIntersects", () => {
    expect(
      buildIndexSpec(
        categorizeFilterFields({ loc: { $geoWithin: { $centerSphere: [[0, 0], 0.1] } } }),
      ),
    ).toEqual({ loc: "2dsphere" });
    expect(
      buildIndexSpec(categorizeFilterFields({ loc: { $geoIntersects: { $geometry: polygon } } })),
    ).toEqual({ loc: "2dsphere" });
  });

  it("suggests 2d, as the first key, for legacy $box / $center / $polygon", () => {
    for (const shape of [
      {
        $box: [
          [0, 0],
          [5, 5],
        ],
      },
      { $center: [[0, 0], 1] },
      {
        $polygon: [
          [0, 0],
          [5, 0],
          [5, 5],
        ],
      },
    ]) {
      const spec = buildIndexSpec(
        categorizeFilterFields({ status: "a", legacy: { $geoWithin: shape } }),
      );
      expect(Object.keys(spec ?? {})).toEqual(["legacy", "status"]);
      expect(spec).toEqual({ legacy: "2d", status: 1 });
    }
  });

  it("does not suggest an index for $near / $nearSphere fields (they already need one to run)", () => {
    const near = { $near: { $geometry: { type: "Point", coordinates: [0, 0] } } };
    expect(buildIndexSpec(categorizeFilterFields({ status: "a", loc: near }))).toEqual({
      status: 1,
    });
    expect(buildIndexSpec(categorizeFilterFields({ loc: { $nearSphere: [0, 0] } }))).toBeNull();
  });

  it("renders the index type in the createIndex command", () => {
    const advice = buildAdvice({
      model: "Place",
      collectionName: "places",
      operation: "find",
      filter: { loc: { $geoWithin: { $geometry: polygon } } },
      explain: normalizeExplain(collscan as MongoExplainDocument, false),
      executionTimeMs: 300,
      config: BASE_CONFIG,
    });
    expect(advice.indexCommand).toBe('db.places.createIndex({"loc":"2dsphere"})');
  });
});

// ---------------------------------------------------------------------------
// Existing indexes
// ---------------------------------------------------------------------------

describe("matchExistingIndex", () => {
  const idx = (name: string, key: Record<string, 1 | -1 | "2dsphere" | "2d">) => ({ name, key });
  const ID = idx("_id_", { _id: 1 });

  it("reports an index with the same keys as covering the suggestion", () => {
    expect(matchExistingIndex({ status: 1 }, [ID, idx("status_1", { status: 1 })])).toEqual({
      name: "status_1",
      key: { status: 1 },
      relation: "covers",
    });
  });

  it("reports a longer index that starts with the suggested keys as covering", () => {
    const existing = idx("s_a", { status: 1, age: -1, name: 1 });
    expect(matchExistingIndex({ status: 1, age: -1 }, [existing])?.relation).toBe("covers");
  });

  it("treats an index with every direction reversed as covering", () => {
    const existing = idx("s_a", { status: -1, age: 1 });
    expect(matchExistingIndex({ status: 1, age: -1 }, [existing])?.relation).toBe("covers");
  });

  it("reports an index that is a prefix of the suggestion as one to extend", () => {
    expect(matchExistingIndex({ status: 1, age: -1 }, [idx("status_1", { status: 1 })])).toEqual({
      name: "status_1",
      key: { status: 1 },
      relation: "prefix",
    });
  });

  it("prefers a covering index over a prefix", () => {
    const indexes = [idx("status_1", { status: 1 }), idx("s_a", { status: 1, age: -1 })];
    expect(matchExistingIndex({ status: 1, age: -1 }, indexes)?.name).toBe("s_a");
  });

  it("ignores unrelated indexes and a different key order", () => {
    const indexes = [ID, idx("age_1", { age: 1 }), idx("a_s", { age: -1, status: 1 })];
    expect(matchExistingIndex({ status: 1, age: -1 }, indexes, ["status"])).toBeNull();
  });

  it("ignores the direction of equality keys, not of sort keys", () => {
    // status is an equality match: {status:-1} reads the same as {status:1}
    expect(
      matchExistingIndex({ status: 1, age: -1 }, [idx("s_a", { status: -1, age: -1 })], ["status"])
        ?.relation,
    ).toBe("covers");
    // only age orders the result, reversed as a whole: MongoDB scans backwards
    expect(
      matchExistingIndex({ status: 1, age: -1 }, [idx("s_a", { status: 1, age: 1 })], ["status"])
        ?.relation,
    ).toBe("covers");
    // two sort keys in mixed directions cannot be served by scanning backwards
    expect(
      matchExistingIndex(
        { status: 1, a: 1, b: -1 },
        [idx("s_a_b", { status: 1, a: 1, b: 1 })],
        ["status"],
      ),
    ).toBeNull();
  });

  it("matches geospatial key types exactly", () => {
    expect(
      matchExistingIndex({ loc: "2dsphere" }, [idx("loc_2dsphere", { loc: "2dsphere" })])?.relation,
    ).toBe("covers");
    expect(matchExistingIndex({ loc: "2dsphere" }, [idx("loc_1", { loc: 1 })])).toBeNull();
  });
});

describe("buildAdvice with existing indexes", () => {
  const base = {
    model: "User",
    collectionName: "users",
    operation: "find",
    filter: { status: "active" },
    explain: normalizeExplain(ixscanHighRatio as MongoExplainDocument, false),
    executionTimeMs: 300,
    config: BASE_CONFIG,
  };

  it("drops the createIndex command when an index already covers the suggestion", () => {
    const advice = buildAdvice({ ...base, indexes: [{ name: "status_1", key: { status: 1 } }] });
    expect(advice.suggestedIndex).toEqual({ status: 1 });
    expect(advice.indexCommand).toBeNull();
    expect(advice.existingIndex).toEqual({
      name: "status_1",
      key: { status: 1 },
      relation: "covers",
    });
    expect(advice.details).toContain("status_1");
    expect(advice.details).not.toContain("Suggested index follows the ESR rule");
  });

  it("keeps the command and names the index it extends", () => {
    const advice = buildAdvice({
      ...base,
      sort: { createdAt: -1 },
      indexes: [{ name: "status_1", key: { status: 1 } }],
    });
    expect(advice.indexCommand).toBe('db.users.createIndex({"status":1,"createdAt":-1})');
    expect(advice.existingIndex?.relation).toBe("prefix");
    expect(advice.details).toContain("extends existing index status_1");
  });

  it("drops the command in raw mode too", () => {
    const advice = buildAdvice({
      ...base,
      config: { ...BASE_CONFIG, advice: "raw" },
      indexes: [{ name: "status_1", key: { status: 1 } }],
    });
    expect(advice.indexCommand).toBeNull();
    expect(advice.existingIndex?.relation).toBe("covers");
  });

  it("reports existingIndex null without index information", () => {
    expect(buildAdvice(base).existingIndex).toBeNull();
  });
});
