import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexCompactEvidenceSince } from "../src/domain/codex-compact-evidence.js";

describe("codexCompactEvidenceSince", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codex-compact-evidence-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRollout(name: string, records: unknown[]): string {
    const file = join(dir, name);
    writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    return file;
  }

  it("confirms native compaction from a top-level compacted record at or after sinceMs", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");
    const file = writeRollout("rollout-1.jsonl", [
      { timestamp: "2026-12-25T09:50:00.000Z", type: "session_meta", payload: { id: "thread-abc", session_id: "thread-abc" } },
      { timestamp: "2026-12-25T09:55:00.000Z", type: "event_msg", payload: { type: "token_count" } },
      { timestamp: "2026-12-25T10:00:03.000Z", type: "compacted", payload: { message: "", replacement_history: [] } },
    ]);

    expect(codexCompactEvidenceSince(file, sinceMs, { sessionId: "thread-abc" })).toEqual({
      state: "compacted",
      observedAt: Date.parse("2026-12-25T10:00:03.000Z"),
    });
  });

  it("confirms native compaction from an event_msg context_compacted record", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");
    const file = writeRollout("rollout-2.jsonl", [
      { timestamp: "2026-12-25T09:58:00.000Z", type: "session_meta", payload: { id: "thread-evt" } },
      { timestamp: "2026-12-25T10:01:00.000Z", type: "event_msg", payload: { type: "context_compacted" } },
    ]);

    expect(codexCompactEvidenceSince(file, sinceMs, { sessionId: "thread-evt" })).toEqual({
      state: "compacted",
      observedAt: Date.parse("2026-12-25T10:01:00.000Z"),
    });
  });

  it("ignores compaction records older than sinceMs and returns not_run when tail covers sinceMs", () => {
    const sinceMs = Date.parse("2026-12-25T10:05:00.000Z");
    const file = writeRollout("rollout-3.jsonl", [
      { timestamp: "2026-12-25T09:50:00.000Z", type: "session_meta", payload: { id: "thread-old" } },
      { timestamp: "2026-12-25T10:00:00.000Z", type: "compacted", payload: { message: "" } },
      { timestamp: "2026-12-25T10:06:00.000Z", type: "event_msg", payload: { type: "token_count" } },
    ]);

    expect(codexCompactEvidenceSince(file, sinceMs, { sessionId: "thread-old" })).toEqual({
      state: "not_run",
    });
  });

  it("rejects a rollout belonging to a different conversation id", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");
    const file = writeRollout("rollout-other.jsonl", [
      { timestamp: "2026-12-25T09:50:00.000Z", type: "session_meta", payload: { id: "thread-other" } },
      { timestamp: "2026-12-25T10:01:00.000Z", type: "compacted", payload: { message: "" } },
    ]);

    const evidence = codexCompactEvidenceSince(file, sinceMs, { sessionId: "thread-expected" });
    expect(evidence.state).toBe("unknown");
    if (evidence.state === "unknown") expect(evidence.detail).toMatch(/belongs to conversation thread-other/i);
  });

  it("returns unknown when session_meta is missing or rollout is unreadable", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");
    const noMeta = writeRollout("rollout-no-meta.jsonl", [
      { timestamp: "2026-12-25T10:01:00.000Z", type: "compacted", payload: { message: "" } },
    ]);
    expect(codexCompactEvidenceSince(noMeta, sinceMs, { sessionId: "thread-1" }).state).toBe("unknown");
    expect(codexCompactEvidenceSince(join(dir, "missing.jsonl"), sinceMs, { sessionId: "thread-1" }).state).toBe("unknown");
    expect(codexCompactEvidenceSince(null, sinceMs, { sessionId: "thread-1" }).state).toBe("unknown");
    expect(codexCompactEvidenceSince(noMeta, sinceMs, { sessionId: null }).state).toBe("unknown");
  });

  it("returns unknown (never not_run) when the bounded tail window does not reach back to sinceMs", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");
    const pad = "x".repeat(400);
    const records: unknown[] = [
      { timestamp: "2026-12-25T09:55:00.000Z", type: "session_meta", payload: { id: "thread-big" } },
      { timestamp: "2026-12-25T10:00:05.000Z", type: "compacted", payload: { message: "" } },
    ];
    for (let i = 0; i < 12; i++) {
      records.push({
        timestamp: new Date(sinceMs + 60_000 + i * 1000).toISOString(),
        type: "event_msg",
        payload: { type: "agent_message", message: pad },
      });
    }
    const file = writeRollout("rollout-big.jsonl", records);

    const evidence = codexCompactEvidenceSince(file, sinceMs, { sessionId: "thread-big", maxBytes: 1024 });
    expect(evidence.state).toBe("unknown");
    if (evidence.state === "unknown") expect(evidence.detail).toMatch(/tail does not reach back/i);
  });

  it("parses session_meta lines larger than 64 KiB (up to 1 MiB) cleanly", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");
    const largePrompt = "é".repeat(40_000); // > 75 KiB UTF-8, straddles 64 KiB boundary with multi-byte chars
    const file = writeRollout("rollout-large-meta.jsonl", [
      {
        timestamp: "2026-12-25T09:50:00.000Z",
        type: "session_meta",
        payload: { id: "thread-large-meta", base_instructions: largePrompt },
      },
      { timestamp: "2026-12-25T10:00:05.000Z", type: "compacted", payload: { message: "" } },
    ]);

    expect(codexCompactEvidenceSince(file, sinceMs, { sessionId: "thread-large-meta" })).toEqual({
      state: "compacted",
      observedAt: Date.parse("2026-12-25T10:00:05.000Z"),
    });
  });
});
