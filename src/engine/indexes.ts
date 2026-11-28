import type { ExistingIndex, IndexKeyType } from "../types/report.types.js";

interface IndexSource {
  indexes(): Promise<Array<{ name?: unknown; key?: unknown }>>;
}

/**
 * listIndexes per collection, cached for `ttlMs` so a burst of slow queries
 * costs one round-trip. A failure (e.g. collection dropped) resolves to
 * undefined: the advice is built without index information, never an error.
 */
export class IndexCache {
  private readonly entries = new WeakMap<
    object,
    { at: number; value: Promise<Array<ExistingIndex> | undefined> }
  >();

  constructor(private readonly ttlMs = 60_000) {}

  get(collection: IndexSource): Promise<Array<ExistingIndex> | undefined> {
    const hit = this.entries.get(collection);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;

    const value = collection.indexes().then(
      (list) =>
        list.map((i) => ({ name: String(i.name), key: i.key as Record<string, IndexKeyType> })),
      () => undefined,
    );
    this.entries.set(collection, { at: Date.now(), value });
    return value;
  }
}
