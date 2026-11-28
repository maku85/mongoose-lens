import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose, { Schema } from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mongooseLens } from "../src/plugin";
import type { LensReport } from "../src/types/report.types";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Resolves on the first report delivered to the custom transport. */
function captureReport(): {
  promise: Promise<LensReport>;
  handler: (r: LensReport) => void;
} {
  let resolve: (r: LensReport) => void;
  const promise = new Promise<LensReport>((res) => {
    resolve = res;
  });
  return { promise, handler: (r) => resolve(r) };
}

/** Wait for all `setImmediate` + microtask callbacks to drain. */
async function flushAsync(ms = 200): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Setup — shared in-memory MongoDB instance
// ---------------------------------------------------------------------------

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

afterEach(async () => {
  // Drop all collections between tests to avoid cross-test state
  const db = mongoose.connection.db;
  if (db) {
    const collections = await db.listCollections().toArray();
    await Promise.all(collections.map((c) => db.dropCollection(c.name)));
  }
  // Clear Mongoose model registry
  for (const name of Object.keys(mongoose.models)) {
    mongoose.deleteModel(name);
  }
});

// ---------------------------------------------------------------------------
// Factory — creates a fresh Model with the lens plugin wired up
// ---------------------------------------------------------------------------

function makeUserModel(
  onReport: (r: LensReport) => void,
  extraConfig: Parameters<typeof mongooseLens>[0] = {},
) {
  const schema = new Schema({
    name: String,
    status: String,
    age: Number,
  });

  schema.plugin(
    mongooseLens({
      thresholds: { executionTimeMs: 0, docsExamined: 0, ratio: 0 },
      sampling: { rate: 1 },
      transport: [{ type: "custom", handler: onReport }],
      ...extraConfig,
    }),
  );

  return mongoose.model("User", schema);
}

// ---------------------------------------------------------------------------
// Automatic middleware — slow query detection
// ---------------------------------------------------------------------------

describe("automatic query interception", () => {
  it("emits a LensReport for a find that exceeds thresholds", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);

    await User.insertMany([
      { name: "Alice", status: "active", age: 25 },
      { name: "Bob", status: "inactive", age: 30 },
    ]);

    await User.find({ status: "active" });
    const report = await promise;

    expect(report.model).toBe("User");
    expect(report.operation).toBe("find");
    expect(report.filter).toEqual({ status: "?" }); // redact is on by default
    expect(typeof report.executionTimeMs).toBe("number");
    expect(["warning", "critical"]).toContain(report.severity);
    expect(report.advice.summary).toBeTruthy();
    expect(report.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("report contains a COLLSCAN stage when no index exists", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);

    await User.create({ name: "Carol", status: "active", age: 22 });
    await User.find({ status: "active" });

    const report = await promise;
    expect(report.stage).toBe("COLLSCAN");
  });

  it("report includes a suggestedIndex for a filter with known fields", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);

    await User.create({ name: "Dan", status: "active", age: 35 });
    await User.find({ status: "active" });

    const report = await promise;
    expect(report.advice.suggestedIndex).not.toBeNull();
    expect(report.advice.indexCommand).toContain("createIndex");
  });

  it("does not emit a report when executionTimeMs is below threshold", async () => {
    const reports: Array<LensReport> = [];
    const schema = new Schema({ name: String });
    schema.plugin(
      mongooseLens({
        thresholds: { executionTimeMs: 99_999, docsExamined: 99_999, ratio: 99_999 },
        sampling: { rate: 1 },
        transport: [
          {
            type: "custom",
            handler: (r) => {
              reports.push(r);
            },
          },
        ],
      }),
    );
    const M = mongoose.model("NoReport", schema);

    await M.create({ name: "X" });
    await M.find({ name: "X" });
    await flushAsync(300);

    expect(reports).toHaveLength(0);
  });

  it("does not emit a report for a slow query that examined few docs at a healthy ratio", async () => {
    const reports: Array<LensReport> = [];
    const User = makeUserModel((r) => reports.push(r), {
      thresholds: { executionTimeMs: 0, docsExamined: 1000, ratio: 10 },
    });

    await User.create({ name: "Healthy", status: "active", age: 30 });
    await User.find({ status: "active" }); // 1 examined, 1 returned
    await flushAsync(300);

    expect(reports).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Aggregate interception
// ---------------------------------------------------------------------------

describe("automatic aggregate interception", () => {
  it("reports a pipeline with stages after $match (explain in stages[].$cursor)", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);

    await User.insertMany([
      { name: "A", status: "active", age: 1 },
      { name: "B", status: "inactive", age: 2 },
    ]);

    await User.aggregate([{ $match: { status: "active" } }, { $group: { _id: "$age" } }]);
    const report = await promise;

    expect(report.operation).toBe("aggregate");
    expect(report.stage).toBe("COLLSCAN");
    expect(report.docsExamined).toBe(2);
    expect(report.advice.suggestedIndex).toEqual({ status: 1 });
  });
});

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

describe("sampling", () => {
  it("skips explain when rate is 0", async () => {
    const reports: Array<LensReport> = [];
    const User = makeUserModel((r) => reports.push(r), { sampling: { rate: 0 } });

    await User.create({ name: "Eve", status: "active", age: 28 });
    await User.find({ status: "active" });
    await flushAsync(300);

    expect(reports).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

describe("circuit breaker", () => {
  it("stops firing after maxExplainsPerWindow is reached", async () => {
    const reports: Array<LensReport> = [];
    const schema = new Schema({ name: String, status: String });
    schema.plugin(
      mongooseLens({
        thresholds: { executionTimeMs: 0, docsExamined: 0, ratio: 0 },
        sampling: { rate: 1 },
        circuitBreaker: { maxExplainsPerWindow: 2, windowMs: 60_000 },
        deduplication: { windowMs: 0 }, // disable dedup to test breaker alone
        transport: [
          {
            type: "custom",
            handler: (r) => {
              reports.push(r);
            },
          },
        ],
      }),
    );
    const M = mongoose.model("CB", schema);

    await M.create({ name: "A", status: "x" });

    // Fire 5 queries with different filters to bypass dedup
    for (let i = 0; i < 5; i++) {
      await M.find({ name: String(i) });
    }
    await flushAsync(500);

    // Circuit breaker allows at most 2 explains in this window
    expect(reports.length).toBeLessThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

describe("deduplication", () => {
  it("does not re-analyse the same query shape within the dedup window", async () => {
    const reports: Array<LensReport> = [];
    const schema = new Schema({ status: String });
    schema.plugin(
      mongooseLens({
        thresholds: { executionTimeMs: 0, docsExamined: 0, ratio: 0 },
        sampling: { rate: 1 },
        deduplication: { windowMs: 60_000 },
        transport: [
          {
            type: "custom",
            handler: (r) => {
              reports.push(r);
            },
          },
        ],
      }),
    );
    const M = mongoose.model("Dedup", schema);

    await M.create({ status: "active" });

    // Same query shape, different values — same plan, analysed once
    await M.find({ status: "active" });
    await M.find({ status: "inactive" });
    await flushAsync(500);

    expect(reports).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// .skipLens() opt-out helper
// ---------------------------------------------------------------------------

describe(".skipLens() query helper", () => {
  it("suppresses the automatic LensReport for the skipped query", async () => {
    const reports: Array<LensReport> = [];
    const User = makeUserModel((r) => reports.push(r));

    await User.create({ name: "Skip", status: "active", age: 20 });

    // Skipped query — should produce no report
    await User.find({ status: "active" }).skipLens();
    await flushAsync(300);

    expect(reports).toHaveLength(0);
  });

  it("only suppresses the query it is called on", async () => {
    const reports: Array<LensReport> = [];
    const User = makeUserModel((r) => reports.push(r), {
      deduplication: { windowMs: 0 },
    });

    await User.create({ name: "Skip2", status: "active", age: 21 });

    await User.find({ status: "active" }).skipLens();
    await User.find({ status: "active" });
    await flushAsync(500);

    // Only the second query should produce a report
    expect(reports).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// .lens() on-demand helper
// ---------------------------------------------------------------------------

describe(".lens() query helper", () => {
  it("returns a LensReport without executing the query as a data fetch", async () => {
    const User = makeUserModel(() => {});
    await User.create({ name: "Frank", status: "active", age: 40 });

    const report = await User.find({ status: "active" }).lens();

    expect(report).toBeDefined();
    expect(report.model).toBe("User");
    expect(report.stage).toBe("COLLSCAN");
    expect(report.advice.suggestedIndex).not.toBeNull();
  });

  it("explains findOne with limit 1, like the real query", async () => {
    const User = makeUserModel(() => {});
    await User.insertMany([
      { name: "A", status: "active", age: 1 },
      { name: "B", status: "active", age: 2 },
      { name: "C", status: "active", age: 3 },
    ]);

    const report = await User.findOne({ status: "active" }).lens();

    expect(report.operation).toBe("findOne");
    expect(report.docsReturned).toBe(1);
    expect(report.docsExamined).toBe(1);
  });

  it("lens() report reflects sort in the index suggestion", async () => {
    const User = makeUserModel(() => {});
    await User.create({ name: "Grace", status: "active", age: 27 });

    const report = await User.find({ status: "active" }).sort({ age: -1 }).lens();

    // ESR: status (equality) → age (sort, descending)
    expect(report.advice.suggestedIndex).toMatchObject({ status: 1, age: -1 });
  });
});

// ---------------------------------------------------------------------------
// Write operations — explained as the equivalent find
// ---------------------------------------------------------------------------

describe("write and count operations", () => {
  it("reports every supported operation, single-doc ops with limit 1", async () => {
    const reports: Array<LensReport> = [];
    const User = makeUserModel((r) => reports.push(r), {
      deduplication: { windowMs: 0 },
      circuitBreaker: { maxExplainsPerWindow: 100, windowMs: 10_000 },
    });
    await User.insertMany([
      { name: "A", status: "active", age: 1 },
      { name: "B", status: "active", age: 2 },
      { name: "C", status: "active", age: 3 },
    ]);
    const f = { status: "active" };
    const byOp = async (run: () => Promise<unknown>): Promise<LensReport> => {
      reports.length = 0;
      await run();
      await flushAsync(150);
      expect(reports).toHaveLength(1);
      return reports[0];
    };

    // Non-destructive first: explain runs after the write, on the same data.
    expect((await byOp(() => User.countDocuments(f))).operation).toBe("countDocuments");

    const many = await byOp(() => User.updateMany(f, { $set: { age: 9 } }));
    expect(many.operation).toBe("updateMany");
    expect(many.docsReturned).toBe(3);

    const one = await byOp(() => User.updateOne(f, { $set: { age: 8 } }));
    expect(one.operation).toBe("updateOne");
    expect(one.docsReturned).toBe(1);

    const foau = await byOp(() => User.findOneAndUpdate(f, { $set: { age: 7 } }));
    expect(foau.operation).toBe("findOneAndUpdate");
    expect(foau.docsReturned).toBe(1);

    expect((await byOp(() => User.findOneAndDelete(f))).operation).toBe("findOneAndDelete");
    expect((await byOp(() => User.deleteOne(f))).operation).toBe("deleteOne");
    expect((await byOp(() => User.deleteMany(f))).operation).toBe("deleteMany");
  });
});

// ---------------------------------------------------------------------------
// Failure isolation — lens errors must never reach the application
// ---------------------------------------------------------------------------

describe("failure isolation", () => {
  /** Make explain() reject on cursors from `method`, leaving normal reads intact. */
  function breakExplain(collection: object, method: "find" | "aggregate"): void {
    const target = collection as Record<string, (...a: Array<unknown>) => { explain: unknown }>;
    const original = target[method].bind(collection);
    vi.spyOn(target, method).mockImplementation((...args) => {
      const cursor = original(...args);
      cursor.explain = () => Promise.reject(new Error("explain boom"));
      return cursor;
    });
  }

  afterEach(() => vi.restoreAllMocks());

  it("a failing explain on a query does not affect the query result", async () => {
    const reports: Array<LensReport> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const User = makeUserModel((r) => reports.push(r));
    await User.create({ name: "E", status: "active", age: 1 });
    breakExplain(User.collection, "find");

    const docs = await User.find({ status: "active" });
    await flushAsync(200);

    expect(docs).toHaveLength(1);
    expect(reports).toHaveLength(0);
    expect(stderr.mock.calls.join("")).toContain("explain error on User.find");
  });

  it("a failing explain on an aggregate does not affect the aggregate result", async () => {
    const reports: Array<LensReport> = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const User = makeUserModel((r) => reports.push(r));
    await User.create({ name: "E", status: "active", age: 1 });
    breakExplain(User.collection, "aggregate");

    const rows = await User.aggregate([{ $match: { status: "active" } }]);
    await flushAsync(200);

    expect(rows).toHaveLength(1);
    expect(reports).toHaveLength(0);
    expect(stderr.mock.calls.join("")).toContain("explain error on User.aggregate");
  });

  it("a failing transport does not stop the others", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { promise, handler } = captureReport();
    const User = makeUserModel(() => {}, {
      transport: [
        {
          type: "custom",
          handler: () => {
            throw new Error("transport boom");
          },
        },
        { type: "custom", handler },
      ],
    });
    await User.create({ name: "T", status: "active", age: 1 });

    await User.find({ status: "active" });
    const report = await promise;

    expect(report.model).toBe("User");
    expect(stderr.mock.calls.join("")).toContain("transport error: Error: transport boom");
  });
});

// ---------------------------------------------------------------------------
// Redaction — filter values never reach reports unless redact: false
// ---------------------------------------------------------------------------

describe("redact", () => {
  it("masks filter values by default but keeps fields, operators and index advice", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);
    await User.create({ name: "R", status: "active", age: 30 });

    await User.find({ status: "active", age: { $gte: 18 } }).sort({ age: -1 });
    const report = await promise;

    expect(report.filter).toEqual({ status: "?", age: { $gte: "?" } });
    expect(report.sort).toEqual({ age: -1 });
    expect(report.advice.suggestedIndex).toEqual({ status: 1, age: -1 });
    expect(JSON.stringify(report)).not.toContain("active");
  });

  it("masks the leading $match of an aggregate", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);
    await User.create({ name: "R", status: "active", age: 30 });

    await User.aggregate([{ $match: { status: "active" } }, { $group: { _id: "$age" } }]);
    const report = await promise;

    expect(report.filter).toEqual({ status: "?" });
  });

  it("omits raw explain when redacting, even with advice 'both'", async () => {
    const User = makeUserModel(() => {}, { advice: "both" });
    await User.create({ name: "R", status: "active", age: 30 });

    const report = await User.find({ status: "active" }).lens();

    expect(report.raw).toBeUndefined();
    expect(report.advice.details).toBeTruthy();
    expect(JSON.stringify(report)).not.toContain("active");
  });

  it("keeps real values and raw explain with redact: false", async () => {
    const User = makeUserModel(() => {}, { advice: "both", redact: false });
    await User.create({ name: "R", status: "active", age: 30 });

    const report = await User.find({ status: "active" }).lens();

    expect(report.filter).toEqual({ status: "active" });
    expect(report.raw).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Geospatial advice — the suggested index must actually be used by MongoDB
// ---------------------------------------------------------------------------

describe("geospatial index advice (end to end)", () => {
  function makePlaceModel(onReport: (r: LensReport) => void) {
    const schema = new Schema({ status: String, geo: Object, legacy: [Number] });
    schema.plugin(
      mongooseLens({
        thresholds: { executionTimeMs: 0, docsExamined: 0, ratio: 0 },
        transport: [{ type: "custom", handler: onReport }],
      }),
    );
    return mongoose.model("Place", schema);
  }

  const cases = {
    "$geoWithin $geometry → 2dsphere": {
      geo: {
        $geoWithin: {
          $geometry: {
            type: "Polygon",
            coordinates: [
              [
                [0, 0],
                [5, 0],
                [5, 5],
                [0, 5],
                [0, 0],
              ],
            ],
          },
        },
      },
    },
    "$geoWithin $box (legacy) → 2d": {
      legacy: {
        $geoWithin: {
          $box: [
            [0, 0],
            [5, 5],
          ],
        },
      },
    },
  };

  for (const [name, geoFilter] of Object.entries(cases)) {
    it(`${name}: creating the suggested index removes the COLLSCAN`, async () => {
      const { promise, handler } = captureReport();
      const Place = makePlaceModel(handler);
      await Place.insertMany(
        Array.from({ length: 50 }, (_, i) => ({
          status: i % 2 ? "a" : "b",
          geo: { type: "Point", coordinates: [i / 10, i / 20] },
          legacy: [i / 10, i / 20],
        })),
      );
      // Geo condition only: an index on any other field would also remove the
      // COLLSCAN and hide a wrong geo suggestion.
      const filter = geoFilter;

      await Place.find(filter);
      const report = await promise;
      expect(report.stage).toBe("COLLSCAN");
      const index = report.advice.suggestedIndex;
      expect(index).not.toBeNull();

      await Place.collection.createIndex(index as Record<string, 1 | -1 | "2d" | "2dsphere">);
      const after = await Place.find(filter).lens();
      expect(after.stage).not.toBe("COLLSCAN");
    });
  }
});

// ---------------------------------------------------------------------------
// Existing indexes — real indexes on MongoDB
// ---------------------------------------------------------------------------

describe("existing indexes", () => {
  afterEach(() => vi.restoreAllMocks());

  async function seed(User: ReturnType<typeof makeUserModel>) {
    await User.insertMany(
      Array.from({ length: 40 }, (_, i) => ({ name: `u${i}`, status: i % 2 ? "a" : "b", age: i })),
    );
  }

  it("does not suggest creating an index that already exists", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);
    await seed(User);
    await User.collection.createIndex({ status: 1 });

    await User.find({ status: "a" });
    const report = await promise;

    expect(report.stage).not.toBe("COLLSCAN");
    expect(report.advice.indexCommand).toBeNull();
    expect(report.advice.existingIndex).toEqual({
      name: "status_1",
      key: { status: 1 },
      relation: "covers",
    });
  });

  it("suggests extending an index that is a prefix of the suggestion", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);
    await seed(User);
    await User.collection.createIndex({ status: 1 });

    await User.find({ status: "a" }).sort({ age: -1 });
    const report = await promise;

    expect(report.advice.indexCommand).toBe('db.users.createIndex({"status":1,"age":-1})');
    expect(report.advice.existingIndex).toMatchObject({ name: "status_1", relation: "prefix" });
  });

  it("recognises an index with a reversed sort key as covering (verified by the plan)", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);
    await seed(User);
    await User.collection.createIndex({ status: 1, age: 1 });

    await User.find({ status: "a" }).sort({ age: -1 });
    const report = await promise;

    // MongoDB scans {status:1, age:1} backwards: no blocking SORT stage
    expect(report.stage).not.toBe("SORT");
    expect(report.advice.indexCommand).toBeNull();
    expect(report.advice.existingIndex).toMatchObject({
      name: "status_1_age_1",
      relation: "covers",
    });
  });

  it("still reports when reading the indexes fails", async () => {
    const { promise, handler } = captureReport();
    const User = makeUserModel(handler);
    await seed(User);
    vi.spyOn(User.collection, "indexes").mockRejectedValue(new Error("listIndexes boom"));

    await User.find({ status: "a" });
    const report = await promise;

    expect(report.advice.existingIndex).toBeNull();
    expect(report.advice.indexCommand).toContain("createIndex");
  });
});
