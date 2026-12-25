import fs from "node:fs";
import type { CompactTranscriptEvidence } from "./compact-transcript-evidence.js";

/**
 * Native Codex rollout JSONL compaction evidence reader.
 *
 * Reads the active conversation's Codex rollout file (`rollout-*.jsonl`) and checks whether
 * Codex recorded a native compaction at or after `sinceMs`:
 * - `{"type":"compacted", "timestamp":"...", ...}` (`RolloutItemWire::Compacted`, emitted on both
 *   manual `/compact` and native auto-compaction in Codex CLI 0.180.0+)
 * - `{"type":"event_msg", "timestamp":"...", "payload":{"type":"context_compacted", ...}}`
 *   (`EventMsg::ContextCompacted`, emitted by older/alternate Codex builds)
 *
 * Safety invariants:
 * - Conversation-bound: verifies `session_meta` at the start of the rollout matches `sessionId`
 *   (`payload.id` or `payload.session_id`). A rollout belonging to a different thread or lacking
 *   verifiable `session_meta` returns `unknown`, never a false confirmation.
 * - Bounded I/O: reads at most `SESSION_META_MAX_HEAD_BYTES` (1 MiB, in growing chunks starting at
 *   64 KiB) for `session_meta` and `maxBytes` (default 8 MiB) from the tail of the rollout.
 * - Reach-back check: returns `not_run` only when the readable slice reaches back to or before
 *   `sinceMs`; otherwise returns `unknown`.
 */
export const CODEX_COMPACT_EVIDENCE_MAX_BYTES_DEFAULT = 8 * 1024 * 1024;
const SESSION_META_CHUNK_BYTES = 64 * 1024;
const SESSION_META_MAX_HEAD_BYTES = 1024 * 1024;

interface CodexRolloutEntry {
  type?: unknown;
  timestamp?: unknown;
  payload?: {
    id?: unknown;
    session_id?: unknown;
    type?: unknown;
  };
}

function readRangeBuffer(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buffer, read, length - read, start + read);
    if (n <= 0) break;
    read += n;
  }
  return buffer.subarray(0, read);
}

function readRangeUtf8(fd: number, start: number, length: number): string {
  return readRangeBuffer(fd, start, length).toString("utf8");
}

function parseEntryTimestamp(entry: CodexRolloutEntry): number {
  return typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
}

function readSessionMeta(fd: number, size: number): { id: string | null; timestamp: number } {
  const maxHead = Math.min(size, SESSION_META_MAX_HEAD_BYTES);
  let headLength = Math.min(maxHead, SESSION_META_CHUNK_BYTES);
  const chunks: Buffer[] = [readRangeBuffer(fd, 0, headLength)];
  while (headLength < maxHead && !chunks[chunks.length - 1]!.includes(0x0a)) {
    const nextLength = Math.min(maxHead, headLength * 2);
    chunks.push(readRangeBuffer(fd, headLength, nextLength - headLength));
    headLength = nextLength;
  }
  const headText = Buffer.concat(chunks).toString("utf8");
  const lines = headText.split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: CodexRolloutEntry;
    try { entry = JSON.parse(line) as CodexRolloutEntry; } catch { continue; }
    if (entry.type !== "session_meta") continue;
    const id = typeof entry.payload?.id === "string" && entry.payload.id.trim()
      ? entry.payload.id.trim()
      : typeof entry.payload?.session_id === "string" && entry.payload.session_id.trim()
        ? entry.payload.session_id.trim()
        : null;
    return { id, timestamp: parseEntryTimestamp(entry) };
  }
  return { id: null, timestamp: NaN };
}

export function codexCompactEvidenceSince(
  transcriptPath: string | null | undefined,
  sinceMs: number,
  opts: { sessionId?: string | null; maxBytes?: number } = {},
): CompactTranscriptEvidence {
  if (!transcriptPath) return { state: "unknown", detail: "no Codex rollout transcript" };
  const sessionId = opts.sessionId?.trim();
  if (!sessionId) return { state: "unknown", detail: "no Codex conversation id for this attempt" };
  if (!Number.isFinite(sinceMs)) return { state: "unknown", detail: "invalid compaction check timestamp" };

  const maxBytes = opts.maxBytes ?? CODEX_COMPACT_EVIDENCE_MAX_BYTES_DEFAULT;
  let fd: number | undefined;
  let meta: { id: string | null; timestamp: number };
  let tailText: string;
  let fromStart: boolean;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { state: "unknown", detail: "Codex rollout transcript is empty" };
    meta = readSessionMeta(fd, size);
    const length = Math.min(size, maxBytes);
    const start = size - length;
    tailText = readRangeUtf8(fd, start, length);
    fromStart = start === 0;
  } catch (error) {
    return { state: "unknown", detail: `Codex rollout unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }

  if (!meta.id) {
    return { state: "unknown", detail: "Codex rollout has no readable session_meta conversation id" };
  }
  if (meta.id !== sessionId) {
    return { state: "unknown", detail: `Codex rollout belongs to conversation ${meta.id}, not ${sessionId}` };
  }

  const lines = tailText.split("\n");
  if (!fromStart) lines.shift();

  let earliest: number | undefined = fromStart && Number.isFinite(meta.timestamp) ? meta.timestamp : undefined;
  const compactedTimes: number[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    const isCandidate = line.includes("\"compacted\"") || line.includes("\"context_compacted\"");
    if (earliest !== undefined && !isCandidate) continue;
    let entry: CodexRolloutEntry;
    try { entry = JSON.parse(line) as CodexRolloutEntry; } catch { continue; }
    const at = parseEntryTimestamp(entry);
    if (!Number.isFinite(at)) continue;
    if (earliest === undefined || at < earliest) earliest = at;
    if (at < sinceMs) continue;
    if (entry.type === "compacted" || (entry.type === "event_msg" && entry.payload?.type === "context_compacted")) {
      compactedTimes.push(at);
    }
  }

  if (compactedTimes.length > 0) {
    compactedTimes.sort((a, b) => a - b);
    return { state: "compacted", observedAt: compactedTimes[0]! };
  }

  if (earliest === undefined || earliest > sinceMs) {
    return { state: "unknown", detail: "this Codex conversation's readable rollout tail does not reach back to the check time" };
  }

  return { state: "not_run" };
}
