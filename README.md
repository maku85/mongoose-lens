# mongoose-lens

[![CI](https://github.com/maku85/mongoose-lens/actions/workflows/ci.yml/badge.svg)](https://github.com/maku85/mongoose-lens/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/mongoose-lens)](https://www.npmjs.com/package/mongoose-lens)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Slow query interceptor and index advisor for Mongoose 8 and 9.

Automatically runs `explain('executionStats')` on queries that exceed configurable thresholds, detects the dominant execution stage (COLLSCAN, SORT, high-ratio FETCH …), and suggests an optimal index following the **ESR rule** (Equality → Sort → Range).

## Features

- Near-zero overhead on fast queries (a timestamp per query); sampling, circuit breaker and deduplication keep explain calls rare
- Non-blocking — explain runs asynchronously via `setImmediate` + bounded concurrency queue
- Human-readable advice with a ready-to-paste `db.collection.createIndex(…)` command
- Three built-in transports: `console`, JSON lines file, custom handler
- On-demand `.lens()` helper for ad-hoc analysis in development
- Dual ESM + CJS output, TypeScript declarations included

## Installation

```sh
npm install mongoose-lens
# or
pnpm add mongoose-lens
```

Requires Node.js ≥ 22. `mongoose` 8 or 9 is a peer dependency. Tested against MongoDB 8.2.

## Quick start

```ts
import mongoose from 'mongoose'
import { mongooseLens } from 'mongoose-lens'

// Register once, before defining models
mongoose.plugin(mongooseLens({
  thresholds: { executionTimeMs: 200 },
  transport: [
    { type: 'console' },
    { type: 'json', path: './logs/slow-queries.jsonl' },
  ],
}))
```

From that point every query or aggregation slower than 200 ms is explained, and reported if the explain shows it did too much work (too many documents examined, or too many examined per document returned).

## Example output

The `console` transport writes to stderr (coloured in a terminal). A `find` on 50,000 users with no index:

```ts
await User.find({ status: 'active' }).sort({ createdAt: -1 }).limit(20)
```

```text
[mongoose-lens] ✖ critical  2026-11-28T16:18:41.092Z
  User.find  14ms

  Stage:      COLLSCAN
  Examined:   50,000 docs → returned 20 (ratio 2500.0:1)
  Summary:    Full collection scan on User.find — no index covers this filter.
  Index:      db.users.createIndex({"status":1,"createdAt":-1})
  Details:    Examined 50,000 docs, returned 20 (ratio 2500.0:1), took 14ms. MongoDB
              scanned every document because no index covers {status}. Performance
              will degrade linearly with collection growth. Suggested index follows
              the ESR rule (Equality → Sort → Range): {"status":1,"createdAt":-1}.
  Filter:     {"status":"?"}
  Sort:       {"createdAt":-1}
```

Filter values are masked by default — see [`redact`](#configuration).

The same data is available as a typed [`LensReport`](#lensreport-shape) object in the `json` and `custom` transports.

## What gets analyzed

| Intercepted | How it is explained |
|---|---|
| `find`, `findOne` | the same find, with its `sort`, `skip`, `limit`, projection, `hint` and `collation` |
| `updateOne`, `updateMany`, `deleteOne`, `deleteMany`, `findOneAndUpdate`, `findOneAndDelete`, `countDocuments` | the equivalent find on the same filter (single-document operations with `limit: 1`). The plan and documents examined match the real operation; the cost of the write itself is not measured. |
| `aggregate` | the whole pipeline. Filter and sort for the index suggestion come only from the leading `$match` / `$sort` stages — after `$group`, `$lookup`, `$project` … fields no longer map to the collection. |

**Severity** is `critical` when any metric reaches 5× its threshold, `warning` otherwise.

**Existing indexes** are read from the collection (cached 60 s) and compared with the suggestion. If one already serves it — same keys, or longer, directions matching or all reversed; the direction of equality keys does not matter — there is no `createIndex` command and `advice.existingIndex` names it (`relation: "covers"`): the details then say why the index is not enough. If an existing index is a prefix of the suggestion, the command is kept and `relation: "prefix"` names the index it extends. If the indexes cannot be read, advice works as before.

**Index suggestions** follow ESR and skip `_id` (always indexed). Geospatial predicates get the index type they need: `2dsphere` for `$geoWithin` with `$geometry` / `$centerSphere` and for `$geoIntersects`; `2d`, as the first key, for legacy `$box` / `$center` / `$polygon`. Fields queried with `$near` / `$nearSphere` are left out: those queries fail without a geo index, so a slow one already has it. `$or` / `$nor` clauses are left out: MongoDB plans each `$or` clause separately and needs one index per clause, which the advice text points out.

## Configuration

```ts
mongooseLens({
  // A query is explained when it exceeds executionTimeMs, and reported only if
  // the explain also shows docsExamined OR ratio at/above its threshold.
  // Slow queries that examined few docs at a healthy ratio are not reported.
  thresholds: {
    executionTimeMs: 200,   // wall-clock ms (default: 200)
    docsExamined:   1000,   // nExaminedDocuments (default: 1000)
    ratio:          10,     // examined / returned ratio (default: 10)
  },

  // Probabilistic sampling — 1 = always, 0 = never.
  sampling: { rate: 1 },

  // Sliding-window circuit breaker.
  circuitBreaker: {
    maxExplainsPerWindow: 10,   // max explains per window
    windowMs:             10_000,
  },

  // Skip re-analysis of the same query shape (model + field names, operators
  // and sort; values ignored) within this window.
  deduplication: { windowMs: 60_000 },

  // Max simultaneous explain() calls in flight.
  explainConcurrency: 2,

  // 'human' (default) — readable summary + details text
  // 'raw'   — empty text fields, LensReport.raw contains the full explain
  // 'both'  — readable text AND LensReport.raw
  // ('raw' and 'both' need redact: false — raw is omitted while redacting)
  advice: 'human',

  // Replace filter values with "?" in every report ({"email":"?"}); fields,
  // operators and sort are kept, index advice is unaffected. Also omits
  // LensReport.raw, which repeats the values. Set false to see real values.
  redact: true,

  transport: [
    { type: 'console' },
    { type: 'json', path: './logs/queries.jsonl' },
    { type: 'custom', handler: async (report) => { /* … */ } },
  ],
})
```

All fields are optional. Missing fields fall back to defaults.

### Running in production

- **Filter values are masked by default** (`redact: true`): reports show `{"email":"?"}`, never the email. Field names, operators and sort directions are still visible. With `redact: false` reports carry the real values and `raw` the full explain: keep them away from shared logs if filters can contain personal data or secrets.
- **Each explain runs the query plan again** on MongoDB. Lower `sampling.rate` (e.g. `0.1`) on busy services; the circuit breaker caps the worst case at `maxExplainsPerWindow` explains per window.
- Deduplication and the circuit breaker are **per process**: with N app instances, expect up to N explains of the same query shape per window.

## LensReport shape

```ts
interface LensReport {
  model:           string;          // e.g. "User"
  operation:       string;          // e.g. "find"
  filter:          Record<string, unknown>;  // values are "?" unless redact: false
  sort?:           Record<string, unknown>;
  stage:           QueryStage;      // "COLLSCAN" | "IXSCAN" | "SORT" | "FETCH" | …
  severity:        "warning" | "critical";
  executionTimeMs: number;
  docsExamined:    number;
  docsReturned:    number;
  ratio:           number;
  timestamp:       string;          // ISO 8601
  advice: {
    summary:        string;
    details:        string;
    suggestedIndex: Record<string, 1 | -1 | "2dsphere" | "2d"> | null;
    existingIndex:  { name: string; key: Record<string, 1 | -1 | "2dsphere" | "2d">;
                      relation: "covers" | "prefix" } | null;
    indexCommand:   string | null;  // null when no index can be suggested or one already covers it
  };
  raw?: object;                     // full explain (advice 'raw'/'both', only with redact: false)
}
```

## On-demand `.lens()` helper

Use `.lens()` during development to inspect a specific query without waiting for it to exceed a threshold:

```ts
const report = await User.find({ status: 'active' }).sort({ createdAt: -1 }).lens()

console.log(report.stage)               // "COLLSCAN"
console.log(report.advice.indexCommand) // db.users.createIndex({"status":1,"createdAt":-1})
```

`.lens()` runs `explain('executionStats')` directly — no sampling, dedup, threshold or circuit-breaker gates apply. No documents are returned to your app, but MongoDB still runs the query plan, so the explain costs about as much as the query itself.

## Per-query opt-out with `.skipLens()`

Use `.skipLens()` to exclude a specific query from automatic lens analysis — useful for internal or system queries you do not want to monitor:

```ts
// This query will not trigger explain or emit any LensReport
await User.findById(systemId).skipLens()
```

`.skipLens()` is chainable and returns the query unchanged. It only suppresses the automatic middleware; `.lens()` is unaffected. It is a query helper, so it is not available on `Model.aggregate()`.

## Custom transport

```ts
import type { LensReport } from 'mongoose-lens'

mongoose.plugin(mongooseLens({
  transport: [{
    type: 'custom',
    handler: async (report: LensReport) => {
      await mySlackClient.post('#alerts', report.advice.summary)
    },
  }],
}))
```

## License

MIT
