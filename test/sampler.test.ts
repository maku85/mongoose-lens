import { Types } from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexCache } from "../src/engine/indexes";
import { CircuitBreaker, ExplainQueue, buildDedupeKey, queryShape } from "../src/engine/sampler";
import { extractLeadingMatchSort } from "../src/middleware/aggregate.middleware";

describe("queryShape", () => {
  it("replaces values but keeps fields, operators and logical structure", () => {
    expect(
      queryShape({ email: "a@b.c", age: { $gte: 18 }, $or: [{ x: 1 }, { y: { $in: [1, 2] } }] }),
    ).toEqual({ email: "?", age: { $gte: "?" }, $or: [{ x: "?" }, { y: { $in: "?" } }] });
  });

  it("treats ObjectId, Date and RegExp as values", () => {
    expect(queryShape({ _id: new Types.ObjectId(), d: new Date(), r: /x/ })).toEqual({
      _id: "?",
      d: "?",
      r: "?",
    });
  });
});

describe("buildDedupeKey", () => {
  it("is the same for queries that differ only in values", () => {
    expect(buildDedupeKey("User", { email: "a" })).toBe(buildDedupeKey("User", { email: "b" }));
  });

  it("is independent of key order", () => {
    expect(buildDedupeKey("User", { a: 1, b: 2 })).toBe(buildDedupeKey("User", { b: 3, a: 4 }));
  });

  it("differs by model, fields and sort", () => {
    const base = buildDedupeKey("User", { email: "a" }, { createdAt: -1 });
    expect(buildDedupeKey("Order", { email: "a" }, { createdAt: -1 })).not.toBe(base);
    expect(buildDedupeKey("User", { name: "a" }, { createdAt: -1 })).not.toBe(base);
    expect(buildDedupeKey("User", { email: "a" }, { createdAt: 1 })).not.toBe(base);
  });

  it("differs for pipelines sharing the same $match", () => {
    const m = { $match: { status: "a" } };
    expect(buildDedupeKey("User", [m, { $group: { _id: "$x" } }])).not.toBe(
      buildDedupeKey("User", [m, { $count: "n" }]),
    );
  });
});

describe("extractLeadingMatchSort", () => {
  it("takes $match and $sort from the leading stages", () => {
    expect(
      extractLeadingMatchSort([{ $match: { a: 1 } }, { $sort: { b: -1 } }, { $limit: 5 }]),
    ).toEqual({ filter: { a: 1 }, sort: { b: -1 } });
  });

  it("ignores $match after a stage that reshapes documents", () => {
    expect(
      extractLeadingMatchSort([{ $group: { _id: "$a", n: { $sum: 1 } } }, { $match: { n: 2 } }]),
    ).toEqual({ filter: {}, sort: undefined });
  });
});

describe("CircuitBreaker", () => {
  afterEach(() => vi.useRealTimers());

  it("rejects past the limit and reopens once the window slides past", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const breaker = new CircuitBreaker({ maxExplainsPerWindow: 2, windowMs: 1000 });

    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.tryAcquire()).toBe(false);

    vi.setSystemTime(1_000_999);
    expect(breaker.tryAcquire()).toBe(false);

    vi.setSystemTime(1_001_001);
    expect(breaker.tryAcquire()).toBe(true);
  });
});

describe("ExplainQueue", () => {
  it("never runs more than `concurrency` tasks at once and runs them all", async () => {
    const queue = new ExplainQueue(2);
    let running = 0;
    let peak = 0;
    let done = 0;
    const task = async (): Promise<void> => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 10));
      running--;
      done++;
    };

    for (let i = 0; i < 5; i++) queue.enqueue(task);
    await new Promise((r) => setTimeout(r, 200));

    expect(done).toBe(5);
    expect(peak).toBe(2);
  });
});

describe("IndexCache", () => {
  afterEach(() => vi.useRealTimers());

  it("reads indexes once per TTL and maps name and key", async () => {
    vi.useFakeTimers({ now: 0 });
    let calls = 0;
    const source = {
      indexes: async () => {
        calls++;
        return [{ v: 2, key: { status: 1 }, name: "status_1" }];
      },
    };
    const cache = new IndexCache(1000);

    expect(await cache.get(source)).toEqual([{ name: "status_1", key: { status: 1 } }]);
    await cache.get(source);
    expect(calls).toBe(1);

    vi.setSystemTime(1001);
    await cache.get(source);
    expect(calls).toBe(2);
  });

  it("resolves to undefined when listIndexes fails", async () => {
    const cache = new IndexCache();
    expect(
      await cache.get({ indexes: () => Promise.reject(new Error("ns not found")) }),
    ).toBeUndefined();
  });
});
