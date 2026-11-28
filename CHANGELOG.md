# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-11-28

### Added
- Advice knows the collection's existing indexes (`listIndexes`, cached 60 s per collection). When an index already serves the suggestion, `indexCommand` is `null` and the details explain why it is not enough (not used by MongoDB, or used but not selective); when an index is a prefix of the suggestion, the details name the index it extends. New `advice.existingIndex` (`name`, `key`, `relation: "covers" | "prefix"`) for JSON and custom transports. If the indexes cannot be read, advice is built as before.

### Fixed
- Geospatial filters got a useless B-tree suggestion (`{ "loc": 1 }`). `$geoWithin` with `$geometry` / `$centerSphere` and `$geoIntersects` now suggest `2dsphere`; legacy `$box` / `$center` / `$polygon` suggest `2d` as the first key; `$near` / `$nearSphere` fields are left out. `AdviceBlock.suggestedIndex` values are typed `IndexKeyType` (`1 | -1 | "2dsphere" | "2d"`), now exported.

## [0.3.0] - 2026-11-28

### Added
- Mongoose 9 support: peer dependency is now `^8.0.0 || ^9.0.0`; CI tests Mongoose 9 on Node 22, 24 and 26 and Mongoose 8 on Node 22.

### Changed
- **Filter values are masked by default** (new `redact` option, default `true`): `report.filter` keeps field names and operators but every value becomes `"?"`, and `report.raw` is omitted because the explain repeats the values. Applies to all transports and `.lens()`; index advice is unchanged. Set `redact: false` for the 0.2.0 behaviour.
- Requires Node.js ≥ 22 (`engines`). Node 18 and 20 are end-of-life and no longer tested; Mongoose 9 and the MongoDB driver 7 require Node ≥ 20.19.

### Fixed
- Console output: wrapped `Summary` / `Details` lines were indented one column past the first line.
- Aggregates executed by the slot-based engine (MongoDB 7+, pushed-down `$group` / `$lookup`) were reported with stage `UNKNOWN`: the stage now comes from the winning plan when the execution stages use SBE names.

## [0.2.0] - 2026-11-27

### Changed
- `docsExamined` and `ratio` thresholds now take effect: a query that exceeds `executionTimeMs` is reported only if its explain also shows `docsExamined` or `ratio` at/above threshold. Previously both were ignored and every slow query was reported.
- Deduplication keys on the query shape (model, field names, operators, sort) instead of the literal filter, so `{ email: "a" }` and `{ email: "b" }` are analysed once per window. Aggregates key on the whole pipeline shape.
- Explain now keeps `limit`, `skip`, projection, `hint` and `collation`; single-document operations (`findOne`, `updateOne`, `deleteOne`, `findOneAnd*`) are explained with `limit: 1`. Previously they were explained as an unbounded `find`, inflating docs examined and ratio.

### Fixed
- ESM build emitted CommonJS (`module: NodeNext` without `"type": "module"`), so `import { mongooseLens } from "mongoose-lens"` failed with "does not provide an export named". `require()` was unaffected. A package smoke test (`pnpm smoke`: pack, then `require` + `import`) now runs in CI and before publish.
- Automatic aggregate analysis never ran: `Aggregate.model` is a method in Mongoose 8, so every slow aggregate failed with an explain error on stderr.
- Aggregates with stages after `$match` (`$group`, `$lookup`, `$addFields` …) were read as 0 docs examined / `UNKNOWN`: stats are now read from `stages[0].$cursor`. Sharded aggregates (`shards.<name>`) and sharded finds (`SHARD_MERGE`) are handled too.
- Index suggestion no longer merges `$or` / `$nor` clauses into one compound index (MongoDB needs one index per `$or` clause); advice details say so.
- Aggregate filter/sort are taken only from the leading `$match` / `$sort` stages, not from stages after `$group`, `$lookup`, etc.
- Suggested `createIndex` command drops the deprecated `{ background: true }` option.

## [0.1.0] - 2026-05-05

### Added
- `mongooseLens()` plugin factory for Mongoose 8+
- Automatic slow-query interception via pre/post hooks (query + aggregate)
- `explain('executionStats')` analysis with dominant-stage detection (COLLSCAN, IXSCAN, SORT, FETCH)
- Index suggester following the ESR rule (Equality → Sort → Range)
- Human-readable advice with suggested `createIndex` command
- Probabilistic sampler (`sampling.rate`)
- Sliding-window circuit breaker (`circuitBreaker.maxExplainsPerWindow`)
- Deduplication cache to skip repeated identical queries (`deduplication.windowMs`)
- Non-blocking async explain queue (`setImmediate` + bounded concurrency)
- Three built-in transports: `console`, `json` (JSONL), `custom`
- On-demand `.lens()` query helper that returns a `LensReport` without executing the query as a data fetch
- `.skipLens()` query helper to opt a specific query out of automatic lens analysis
- `advice: 'both'` mode documented (human-readable text + raw explain in `LensReport.raw`)
- Dual ESM + CJS output with full TypeScript declarations
