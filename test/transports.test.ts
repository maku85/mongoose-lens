import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleTransport } from "../src/transports/console.transport";
import { JsonTransport } from "../src/transports/json.transport";
import type { LensReport } from "../src/types/report.types";

// biome-ignore lint/suspicious/noControlCharactersInRegex: matches ANSI colour codes
const ANSI = /\x1b\[[0-9;]*m/g;

const REPORT: LensReport = {
  timestamp: "2026-11-28T10:00:00.000Z",
  model: "User",
  operation: "find",
  executionTimeMs: 1234,
  docsExamined: 50_000,
  docsReturned: 5,
  ratio: 10_000,
  stage: "COLLSCAN",
  severity: "critical",
  filter: { status: "active" },
  sort: { createdAt: -1 },
  advice: {
    summary: "Full collection scan on User.find — no index covers this filter.",
    existingIndex: null,
    suggestedIndex: { status: 1, createdAt: -1 },
    indexCommand: 'db.users.createIndex({"status":1,"createdAt":-1})',
    details: "Examined 50,000 docs.",
  },
};

describe("JsonTransport", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lens-json-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("creates missing directories and appends one JSON line per report", async () => {
    const path = join(dir, "nested", "deeper", "queries.jsonl");
    const t = new JsonTransport(path);

    await t.write(REPORT);
    await t.write({ ...REPORT, model: "Order" });

    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual(REPORT);
    expect(JSON.parse(lines[1]).model).toBe("Order");
  });
});

describe("ConsoleTransport", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes a formatted block with the key fields to stderr", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write");

    await new ConsoleTransport().write(REPORT);

    const out = stderr.mock.calls.join("");
    expect(out).toContain("critical");
    expect(out).toContain("User.find");
    expect(out).toContain("1234ms");
    expect(out).toContain("COLLSCAN");
    expect(out).toContain("ratio 10000.0:1");
    expect(out).toContain('db.users.createIndex({"status":1,"createdAt":-1})');
    expect(out).toContain('{"status":"active"}');
    expect(stdout).not.toHaveBeenCalled();
  });

  it("aligns wrapped continuation lines with the first line's value", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const longDetails = "word ".repeat(60).trim();

    await new ConsoleTransport().write({
      ...REPORT,
      advice: { ...REPORT.advice, details: longDetails },
    });

    const lines = stderr.mock.calls.join("").replace(ANSI, "").split("\n");
    const first = lines.findIndex((l) => l.includes("Details:"));
    const valueCol = lines[first].indexOf("word");
    expect(lines[first + 1].search(/\S/)).toBe(valueCol);
  });
});
