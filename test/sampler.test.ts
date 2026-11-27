import { Types } from "mongoose";
import { buildDedupeKey, queryShape } from "../src/engine/sampler";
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
