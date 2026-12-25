import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { CompactSignal, CompactSignalSince } from "./claude-compaction-enforcer.js";
import type { CompactTranscriptEvidence } from "./compact-transcript-evidence.js";
import { physicalSessionName } from "./session-registry.js";
import { isValidAntigravityUuid } from "../adapters/antigravity-launch.js";
import {
  decodeProtoLengthDelimitedFields,
  decodeTrajectoryOwnership,
} from "../adapters/antigravity-resume.js";

/**
 * Antigravity (`agy`) compaction completion evidence reader (ADR 0003).
 *
 * Bare `/compact` in `agy` leaves `statusLine.context_window` unchanged until the next
 * user turn completes, so compaction confirmation must NEVER rely on a context-percentage
 * drop. Instead, authoritative completion proof inspects:
 * 1. `transcript_full.jsonl` (tail-bounded read, regular non-symlink file check) for a
 *    `USER_INPUT` starting with `/compact` followed by a `CHECKPOINT` (`status: "DONE"`)
 *    at or after `sinceMs`.
 * 2. Read-only SQLite fallback `conversations/<id>.db` (`steps` table: `step_type = 14`
 *    `USER_INPUT("/compact")` followed by `step_type = 23, status = 3` `CHECKPOINT DONE`,
 *    regular non-symlink file check + bounded size/row reads + conversation ownership check).
 * 3. Paired with `Stop(terminationReason: "TERMINAL_CUSTOM_HOOK", fullyIdle: true)` via
 *    `createAntigravityCompactSignalSince`, which NEVER releases on `Stop` alone without
 *    `CHECKPOINT(DONE)` confirmation.
 */
export const ANTIGRAVITY_COMPACT_EVIDENCE_MAX_BYTES_DEFAULT = 8 * 1024 * 1024;
export const ANTIGRAVITY_CONVERSATION_DB_MAX_BYTES = 512 * 1024 * 1024;
export const ANTIGRAVITY_DB_STEP_USER_INPUT = 14;
export const ANTIGRAVITY_DB_STEP_CHECKPOINT = 23;
export const ANTIGRAVITY_DB_STATUS_DONE = 3;

const DB_MAX_SCANNED_STEPS = 500;
const DB_MAX_STEP_BLOB_BYTES = 256 * 1024;
const DB_MAX_METADATA_BLOB_BYTES = 1024 * 1024;
const WHOLE_SECOND_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:?\d{2})$/;
const BRAIN_SEGMENT_RE = /^(.+)[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]/i;
const BRAIN_PLACEHOLDER_RE = /[\\/]brain[\\/]\.system_generated[\\/]/i;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface AntigravityCompactEvidenceOptions {
  sessionId?: string | null;
  maxBytes?: number;
  /** Override home directory when deriving `~/.gemini/antigravity-cli/conversations/<id>.db`. */
  homeDir?: string;
  /** Explicit conversation DB path override (primarily for tests). */
  conversationDbPath?: string | null;
  /** Override DB size cap (primarily for tests). */
  maxDbBytes?: number;
  /**
   * When true, matches any `CHECKPOINT` (`status: "DONE"`) strictly at or after `sinceMs`
   * even without a preceding `USER_INPUT("/compact")` (used for detecting native auto-compaction
   * before OpenRig submitted `/compact`). Default: false.
   */
  allowNativeAutoCheckpoint?: boolean;
}

interface AgyTranscriptLine {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  source?: unknown;
  created_at?: unknown;
  timestamp?: unknown;
  content?: unknown;
}

interface TimedStep {
  stepIndex: number | null;
  at: number;
}

const USER_REQUEST_OPEN_RE = /^<USER_REQUEST(?:\s[^>]*)?>/i;
const USER_REQUEST_CLOSE_RE = /<\/USER_REQUEST>/i;

function unwrapUserRequestContent(content: string): string {
  const trimmed = content.trim();
  const openMatch = USER_REQUEST_OPEN_RE.exec(trimmed);
  if (!openMatch) return trimmed;
  const afterOpen = trimmed.slice(openMatch[0].length);
  let closeIdx = -1;
  let searchIdx = 0;
  while (searchIdx <= afterOpen.length) {
    const match = USER_REQUEST_CLOSE_RE.exec(afterOpen.slice(searchIdx));
    if (!match) break;
    closeIdx = searchIdx + match.index;
    searchIdx = closeIdx + match[0].length;
  }
  if (closeIdx < 0) return trimmed;
  return afterOpen.slice(0, closeIdx).trim();
}

export function isCompactCommandContent(content: string): boolean {
  const body = unwrapUserRequestContent(content);
  return body === "/compact" || /^\/compact(?:\s|$)/.test(body);
}

/** Resolve the canonical `transcript_full.jsonl` path for a valid Antigravity conversation UUID. */
export function resolveAntigravityTranscriptPath(
  sessionId: string | null | undefined,
  homeDir: string = os.homedir(),
): string | null {
  const id = sessionId?.trim();
  if (!isValidAntigravityUuid(id)) return null;
  return path.join(homeDir, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
}

/**
 * Resolve the conversation SQLite DB path for fallback verification.
 * Strictly requires a valid UUID `sessionId` (preventing path traversal) unless an
 * explicit `conversationDbPath` override is supplied.
 */
export function resolveAntigravityConversationDbPath(
  sessionId: string | null | undefined,
  opts: { transcriptPath?: string | null; homeDir?: string; conversationDbPath?: string | null } = {},
): string | null {
  if (opts.conversationDbPath) return opts.conversationDbPath;
  const id = sessionId?.trim();
  if (!isValidAntigravityUuid(id)) return null;
  if (opts.transcriptPath) {
    const match = BRAIN_SEGMENT_RE.exec(opts.transcriptPath);
    if (match?.[1]) {
      return path.join(match[1], "conversations", `${id}.db`);
    }
  }
  const homeDir = opts.homeDir ?? os.homedir();
  return path.join(homeDir, ".gemini", "antigravity-cli", "conversations", `${id}.db`);
}

function isAtOrAfterSince(rawTs: string | null, atMs: number, sinceMs: number, allowWholeSecondMatch: boolean): boolean {
  if (atMs >= sinceMs) return true;
  if (allowWholeSecondMatch && rawTs && WHOLE_SECOND_ISO_RE.test(rawTs.trim())) {
    return atMs >= Math.floor(sinceMs / 1000) * 1000;
  }
  return false;
}

function readRangeUtf8(fd: number, start: number, length: number): string {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buffer, read, length - read, start + read);
    if (n <= 0) break;
    read += n;
  }
  return buffer.subarray(0, read).toString("utf8");
}

/** Decode a `google.protobuf.Timestamp` message (field 1: seconds, field 2: nanos) into epoch ms. */
export function decodeProtobufTimestampMs(bytes: Uint8Array): number | null {
  let offset = 0;
  let seconds: number | null = null;
  let nanos = 0;

  const readVarint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 64; shift += 7) {
      const byte = bytes[offset++];
      if (byte === undefined) throw new Error("Truncated varint");
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };

  try {
    while (offset < bytes.length) {
      const key = readVarint();
      const wire = key % 8;
      const field = Math.floor(key / 8);
      if (wire === 0) {
        const val = readVarint();
        if (field === 1) seconds = val;
        else if (field === 2) nanos = val;
      } else if (wire === 1) {
        offset += 8;
      } else if (wire === 2) {
        const len = readVarint();
        offset += len;
      } else if (wire === 5) {
        offset += 4;
      } else {
        return null;
      }
    }
    if (offset > bytes.length) return null;
  } catch {
    return null;
  }

  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (!Number.isFinite(nanos) || nanos < 0 || nanos >= 1_000_000_000) return null;
  return seconds * 1000 + Math.floor(nanos / 1_000_000);
}

/** Decode `created_at` (field 1 `google.protobuf.Timestamp`) from `steps.metadata` protobuf bytes. */
export function decodeStepMetadataCreatedAtMs(metadata: Uint8Array | null | undefined): number | null {
  if (!(metadata instanceof Uint8Array) || metadata.byteLength === 0 || metadata.byteLength > DB_MAX_STEP_BLOB_BYTES) {
    return null;
  }
  try {
    for (const [field, value] of decodeProtoLengthDelimitedFields(metadata)) {
      if (field === 1) {
        return decodeProtobufTimestampMs(value);
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Decode `created_at` from `steps.step_payload` embedded `metadata` (field 5) when `steps.metadata` is absent. */
function decodeStepPayloadCreatedAtMs(payload: Uint8Array | null | undefined): number | null {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > DB_MAX_STEP_BLOB_BYTES) {
    return null;
  }
  try {
    for (const [field, value] of decodeProtoLengthDelimitedFields(payload)) {
      if (field === 5) {
        return decodeStepMetadataCreatedAtMs(value);
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** Inspect `steps.step_payload` of a `USER_INPUT` (`step_type = 14`) row for `/compact`. */
export function decodeUserInputIsCompactCommand(payload: Uint8Array | null | undefined): boolean {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > DB_MAX_STEP_BLOB_BYTES) {
    return false;
  }
  try {
    for (const [field, value] of decodeProtoLengthDelimitedFields(payload)) {
      // Field 19 in agy's Step proto is the `user_input` sub-message.
      if (field !== 19) continue;
      for (const [subField, subValue] of decodeProtoLengthDelimitedFields(value)) {
        // Field 2 is `user_response` string.
        if (subField === 2) {
          try {
            if (isCompactCommandContent(utf8Decoder.decode(subValue))) return true;
          } catch {
            // non-UTF8 payload
          }
        }
        // Field 1 is repeated `items` where sub-field 1 is text.
        if (subField === 1) {
          try {
            for (const [itemField, itemValue] of decodeProtoLengthDelimitedFields(subValue)) {
              if (itemField !== 1) continue;
              try {
                if (isCompactCommandContent(utf8Decoder.decode(itemValue))) return true;
              } catch {
                // non-UTF8 item
              }
            }
          } catch {
            // ignore non-nested item
          }
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function evaluateTimedSteps(input: {
  commands: TimedStep[];
  checkpoints: TimedStep[];
  earliest: number | undefined;
  sinceMs: number;
  allowNativeAutoCheckpoint: boolean;
  notReachedDetail: string;
}): CompactTranscriptEvidence {
  const { commands, checkpoints, earliest, sinceMs, allowNativeAutoCheckpoint, notReachedDetail } = input;
  checkpoints.sort((a, b) => a.at - b.at || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));
  commands.sort((a, b) => a.at - b.at || (a.stepIndex ?? 0) - (b.stepIndex ?? 0));

  if (allowNativeAutoCheckpoint) {
    const first = checkpoints[0];
    if (first !== undefined) {
      return { state: "compacted", observedAt: Math.max(first.at, sinceMs) };
    }
  } else {
    const paired = checkpoints.find((checkpoint) =>
      commands.some((cmd) =>
        cmd.at <= checkpoint.at
        && (cmd.stepIndex === null || checkpoint.stepIndex === null || cmd.stepIndex < checkpoint.stepIndex),
      ),
    );
    if (paired !== undefined) {
      return { state: "compacted", observedAt: Math.max(paired.at, sinceMs) };
    }
  }

  if (earliest === undefined || earliest > sinceMs) {
    return { state: "unknown", detail: notReachedDetail };
  }

  if (!allowNativeAutoCheckpoint && commands.length > 0) {
    const newest = commands[commands.length - 1]!;
    return { state: "ran_without_boundary", observedAt: Math.max(newest.at, sinceMs) };
  }

  return { state: "not_run" };
}

type TranscriptReadOutcome =
  | { kind: "verdict"; evidence: CompactTranscriptEvidence; canFallbackToDb: boolean }
  | { kind: "missing"; detail: string };

function readTranscriptEvidence(
  transcriptPath: string,
  sinceMs: number,
  sessionId: string,
  maxBytes: number,
  allowNativeAutoCheckpoint: boolean,
): TranscriptReadOutcome {
  // Placeholder paths without a conversation UUID cannot prove conversation ownership.
  if (BRAIN_PLACEHOLDER_RE.test(transcriptPath)) {
    return { kind: "missing", detail: "Antigravity transcript path is a placeholder without a conversation UUID" };
  }
  // When transcriptPath lies under brain/<id>/.system_generated/, enforce strict conversation binding.
  const brainMatch = BRAIN_SEGMENT_RE.exec(transcriptPath);
  if (brainMatch?.[2] && brainMatch[2].toLowerCase() !== sessionId.toLowerCase()) {
    return {
      kind: "verdict",
      evidence: {
        state: "unknown",
        detail: `Antigravity transcript belongs to conversation ${brainMatch[2]}, not ${sessionId}`,
      },
      canFallbackToDb: false,
    };
  }

  // Prefer sibling transcript_full.jsonl if a caller passed compact transcript.jsonl and full exists.
  let effectivePath = transcriptPath;
  if (path.basename(transcriptPath) === "transcript.jsonl") {
    const siblingFull = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
    try {
      const siblingStat = fs.lstatSync(siblingFull);
      if (!siblingStat.isSymbolicLink() && siblingStat.isFile()) {
        effectivePath = siblingFull;
      }
    } catch {
      // fall through to given path
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(effectivePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { kind: "missing", detail: "Antigravity transcript_full.jsonl does not exist yet" };
    }
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: `Antigravity transcript unreadable (${code ?? "error"})` },
      canFallbackToDb: true,
    };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: "Antigravity transcript path is a symlink or not a regular file" },
      canFallbackToDb: false,
    };
  }

  if (stat.size === 0) {
    return { kind: "missing", detail: "Antigravity transcript_full.jsonl is empty" };
  }

  let fd: number | undefined;
  let tailText: string;
  let fromStart: boolean;
  try {
    const openFlags = fs.constants.O_RDONLY
      | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0)
      | (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(effectivePath, openFlags);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      return {
        kind: "verdict",
        evidence: { state: "unknown", detail: "Antigravity transcript is not a regular file" },
        canFallbackToDb: false,
      };
    }
    const size = fdStat.size;
    if (size === 0) {
      return { kind: "missing", detail: "Antigravity transcript_full.jsonl is empty" };
    }
    const length = Math.min(size, maxBytes);
    const start = size - length;
    tailText = readRangeUtf8(fd, start, length);
    fromStart = start === 0;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return {
        kind: "verdict",
        evidence: { state: "unknown", detail: "Antigravity transcript path is a symlink" },
        canFallbackToDb: false,
      };
    }
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: `Antigravity transcript unreadable (${code ?? "error"})` },
      canFallbackToDb: true,
    };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }

  const lines = tailText.split("\n");
  if (!fromStart) lines.shift();

  let earliest: number | undefined;
  const commands: TimedStep[] = [];
  const checkpoints: TimedStep[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    const isCandidate = line.includes("\"CHECKPOINT\"") || line.includes("\"USER_INPUT\"");
    if (earliest !== undefined && !isCandidate) continue;
    let entry: AgyTranscriptLine;
    try {
      entry = JSON.parse(line) as AgyTranscriptLine;
    } catch {
      continue;
    }
    const rawTs = typeof entry.created_at === "string"
      ? entry.created_at
      : typeof entry.timestamp === "string"
        ? entry.timestamp
        : null;
    const at = rawTs ? Date.parse(rawTs) : NaN;
    if (!Number.isFinite(at)) continue;
    if (earliest === undefined || at < earliest) earliest = at;
    if (!isAtOrAfterSince(rawTs, at, sinceMs, !allowNativeAutoCheckpoint)) continue;

    const stepIndex = typeof entry.step_index === "number" && Number.isInteger(entry.step_index)
      ? entry.step_index
      : null;
    const effectiveAt = Math.max(at, sinceMs);

    if (entry.type === "CHECKPOINT" && entry.status === "DONE") {
      checkpoints.push({ stepIndex, at: effectiveAt });
    } else if (entry.type === "USER_INPUT" && typeof entry.content === "string" && isCompactCommandContent(entry.content)) {
      commands.push({ stepIndex, at: effectiveAt });
    }
  }

  const evidence = evaluateTimedSteps({
    commands,
    checkpoints,
    earliest,
    sinceMs,
    allowNativeAutoCheckpoint,
    notReachedDetail: "this Antigravity conversation's readable transcript_full.jsonl tail does not reach back to the check time",
  });
  return {
    kind: "verdict",
    evidence,
    canFallbackToDb: evidence.state !== "compacted",
  };
}

type DbReadOutcome =
  | { kind: "verdict"; evidence: CompactTranscriptEvidence }
  | { kind: "missing"; detail: string };

function readConversationDbEvidence(
  dbPath: string,
  sinceMs: number,
  sessionId: string,
  maxDbBytes: number,
  allowNativeAutoCheckpoint: boolean,
): DbReadOutcome {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dbPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { kind: "missing", detail: "Antigravity conversation database does not exist" };
    }
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: `Antigravity conversation DB unreadable (${code ?? "error"})` },
    };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: "Antigravity conversation DB path is a symlink or not a regular file" },
    };
  }
  if (stat.size === 0) {
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: "Antigravity conversation DB is empty (0 bytes)" },
    };
  }
  if (stat.size > maxDbBytes) {
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: `Antigravity conversation DB exceeds safe size bound (${stat.size} > ${maxDbBytes} bytes)` },
    };
  }

  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 100");
    db.pragma("query_only = ON");

    // Verify conversation ownership in trajectory_meta if present.
    const hasMetaTable = !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_meta' LIMIT 1",
    ).get();
    if (hasMetaTable) {
      const metaRows = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 2").all() as Array<{ cascade_id?: unknown }>;
      for (const row of metaRows) {
        if (typeof row.cascade_id === "string" && row.cascade_id.trim() && row.cascade_id.trim().toLowerCase() !== sessionId.toLowerCase()) {
          return {
            kind: "verdict",
            evidence: {
              state: "unknown",
              detail: `Antigravity conversation DB cascade_id (${row.cascade_id}) does not match ${sessionId}`,
            },
          };
        }
      }
    }

    // Verify conversation ownership in trajectory_metadata_blob if present.
    const hasBlobTable = !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob' LIMIT 1",
    ).get();
    if (hasBlobTable) {
      const blobRows = db.prepare(
        "SELECT data, length(data) AS byte_len FROM trajectory_metadata_blob LIMIT 2",
      ).all() as Array<{ data?: unknown; byte_len?: unknown }>;
      if (blobRows.length === 1) {
        const byteLen = typeof blobRows[0]?.byte_len === "number" ? blobRows[0].byte_len : -1;
        const data = blobRows[0]?.data;
        if (data instanceof Uint8Array && byteLen >= 0 && byteLen <= DB_MAX_METADATA_BLOB_BYTES && data.byteLength <= DB_MAX_METADATA_BLOB_BYTES) {
          const decoded = decodeTrajectoryOwnership(data);
          if (decoded?.sessionId && decoded.sessionId.toLowerCase() !== sessionId.toLowerCase()) {
            return {
              kind: "verdict",
              evidence: {
                state: "unknown",
                detail: `Antigravity conversation DB metadata belongs to ${decoded.sessionId}, not ${sessionId}`,
              },
            };
          }
        }
      }
    }

    const hasStepsTable = !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1",
    ).get();
    if (!hasStepsTable) {
      return {
        kind: "verdict",
        evidence: { state: "unknown", detail: "Antigravity conversation DB is missing the steps table" },
      };
    }

    let earliest: number | undefined;
    const earliestRow = db.prepare(
      `SELECT idx,
        CASE WHEN length(metadata) <= ? THEN metadata ELSE NULL END AS metadata,
        CASE WHEN metadata IS NULL AND length(step_payload) <= ? THEN step_payload ELSE NULL END AS step_payload
       FROM steps ORDER BY idx ASC LIMIT 1`,
    ).get(DB_MAX_STEP_BLOB_BYTES, DB_MAX_STEP_BLOB_BYTES) as { idx?: unknown; metadata?: Uint8Array | null; step_payload?: Uint8Array | null } | undefined;
    if (earliestRow) {
      const firstAt = decodeStepMetadataCreatedAtMs(earliestRow.metadata) ?? decodeStepPayloadCreatedAtMs(earliestRow.step_payload);
      if (firstAt !== null && Number.isFinite(firstAt)) earliest = firstAt;
    }

    const rows = db.prepare(
      `SELECT idx, step_type, status,
        CASE WHEN length(metadata) <= ? THEN metadata ELSE NULL END AS metadata,
        CASE WHEN (step_type = ? OR metadata IS NULL) AND length(step_payload) <= ? THEN step_payload ELSE NULL END AS step_payload
       FROM steps
       WHERE step_type IN (?, ?)
       ORDER BY idx DESC
       LIMIT ?`,
    ).all(
      DB_MAX_STEP_BLOB_BYTES,
      ANTIGRAVITY_DB_STEP_USER_INPUT,
      DB_MAX_STEP_BLOB_BYTES,
      ANTIGRAVITY_DB_STEP_USER_INPUT,
      ANTIGRAVITY_DB_STEP_CHECKPOINT,
      DB_MAX_SCANNED_STEPS,
    ) as Array<{
      idx?: unknown;
      step_type?: unknown;
      status?: unknown;
      metadata?: Uint8Array | null;
      step_payload?: Uint8Array | null;
    }>;

    const commands: TimedStep[] = [];
    const checkpoints: TimedStep[] = [];

    for (const row of rows) {
      const at = decodeStepMetadataCreatedAtMs(row.metadata) ?? decodeStepPayloadCreatedAtMs(row.step_payload);
      if (at === null || !Number.isFinite(at)) continue;
      if (earliest === undefined || at < earliest) earliest = at;
      if (at < sinceMs) continue;

      const stepIndex = typeof row.idx === "number" && Number.isInteger(row.idx) ? row.idx : null;
      if (row.step_type === ANTIGRAVITY_DB_STEP_CHECKPOINT && row.status === ANTIGRAVITY_DB_STATUS_DONE) {
        checkpoints.push({ stepIndex, at });
      } else if (row.step_type === ANTIGRAVITY_DB_STEP_USER_INPUT && decodeUserInputIsCompactCommand(row.step_payload)) {
        commands.push({ stepIndex, at });
      }
    }

    return {
      kind: "verdict",
      evidence: evaluateTimedSteps({
        commands,
        checkpoints,
        earliest,
        sinceMs,
        allowNativeAutoCheckpoint,
        notReachedDetail: "this Antigravity conversation DB's readable steps do not reach back to the check time",
      }),
    };
  } catch (error) {
    return {
      kind: "verdict",
      evidence: { state: "unknown", detail: `Antigravity conversation DB read failed (${(error as Error).message})` },
    };
  } finally {
    try { db?.close(); } catch { /* ignore readonly close error */ }
  }
}

/**
 * Inspect Antigravity's `transcript_full.jsonl` (primary) and read-only `conversations/<id>.db`
 * (fallback) to prove whether bare `/compact` produced a `CHECKPOINT` (`status: "DONE"`) at or
 * after `sinceMs` for conversation `sessionId`.
 */
export function antigravityCompactEvidenceSince(
  transcriptPath: string | null | undefined,
  sinceMs: number,
  opts: AntigravityCompactEvidenceOptions = {},
): CompactTranscriptEvidence {
  const sessionId = opts.sessionId?.trim();
  if (!sessionId) return { state: "unknown", detail: "no Antigravity conversation id for this attempt" };
  if (!Number.isFinite(sinceMs)) return { state: "unknown", detail: "invalid compaction check timestamp" };

  const maxBytes = opts.maxBytes ?? ANTIGRAVITY_COMPACT_EVIDENCE_MAX_BYTES_DEFAULT;
  const maxDbBytes = opts.maxDbBytes ?? ANTIGRAVITY_CONVERSATION_DB_MAX_BYTES;
  const allowNativeAutoCheckpoint = opts.allowNativeAutoCheckpoint === true;
  const effectiveTranscriptPath = transcriptPath || resolveAntigravityTranscriptPath(sessionId, opts.homeDir);

  let transcriptOutcome: TranscriptReadOutcome | null = null;
  if (effectiveTranscriptPath) {
    transcriptOutcome = readTranscriptEvidence(
      effectiveTranscriptPath,
      sinceMs,
      sessionId,
      maxBytes,
      allowNativeAutoCheckpoint,
    );
    if (transcriptOutcome.kind === "verdict" && !transcriptOutcome.canFallbackToDb) {
      return transcriptOutcome.evidence;
    }
  }

  const dbPath = resolveAntigravityConversationDbPath(sessionId, {
    transcriptPath: effectiveTranscriptPath,
    homeDir: opts.homeDir,
    conversationDbPath: opts.conversationDbPath,
  });
  if (dbPath) {
    const dbOutcome = readConversationDbEvidence(dbPath, sinceMs, sessionId, maxDbBytes, allowNativeAutoCheckpoint);
    if (dbOutcome.kind === "verdict") {
      if (dbOutcome.evidence.state === "compacted") {
        return dbOutcome.evidence;
      }
      if (!transcriptOutcome || transcriptOutcome.kind === "missing" || transcriptOutcome.evidence.state === "unknown") {
        return dbOutcome.evidence;
      }
      // Preserve transcript verdict when DB did not confirm compaction (e.g. transcript saw ran_without_boundary).
      if (dbOutcome.evidence.state === "ran_without_boundary" && transcriptOutcome.evidence.state === "not_run") {
        return dbOutcome.evidence;
      }
    }
  }

  if (transcriptOutcome?.kind === "verdict") {
    return transcriptOutcome.evidence;
  }
  return {
    state: "unknown",
    detail: transcriptOutcome?.detail ?? "no readable Antigravity transcript_full.jsonl or conversation DB",
  };
}

/**
 * Find the earliest Antigravity `Stop(terminationReason: "TERMINAL_CUSTOM_HOOK", fullyIdle: true)`
 * activity event recorded for this seat and occupant generation at or after `sinceMs`.
 *
 * Reads only the existing `events` table (`type = 'agent.activity'`) — never writes to
 * `205_compaction_readings`.
 */
export function findAntigravityCompactStop(
  db: Database.Database,
  input: {
    sessionName: string;
    sinceMs: number;
    generation: string;
    isRegisteredOccupantGeneration?: (nodeId: string, generation: string) => boolean;
    isOccupantContinuedByAdoption?: (nodeId: string, generation: string) => boolean;
  },
): CompactSignal | null {
  if (!input.generation || !Number.isFinite(input.sinceMs)) return null;
  const physical = physicalSessionName(db, input.sessionName);
  const sessionRow = db.prepare(
    "SELECT node_id FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1",
  ).get(physical) as { node_id: string } | undefined;
  const nodeId = sessionRow?.node_id;
  if (!nodeId) return null;

  const recordedBefore = new Date(Math.floor(input.sinceMs / 1000) * 1000 - 1000).toISOString().slice(0, 19).replace("T", " ");
  const rows = db.prepare(`
    SELECT payload FROM events
    WHERE node_id = ? AND type = 'agent.activity'
      AND seq > COALESCE((SELECT seq FROM events WHERE node_id = ? AND type = 'agent.activity' AND created_at < ?
                          ORDER BY seq DESC LIMIT 1), 0)
      AND json_extract(payload, '$.activity.rawEvent') = 'Stop'
      AND json_extract(payload, '$.activity.rawSubtype') = 'TERMINAL_CUSTOM_HOOK'
      AND json_extract(payload, '$.activity.state') = 'idle'
      AND json_extract(payload, '$.activity.generation') IS NOT NULL
      AND json_extract(payload, '$.activity.eventAt') >= ?
    ORDER BY seq DESC LIMIT 200`,
  ).all(nodeId, nodeId, recordedBefore, new Date(input.sinceMs).toISOString()) as Array<{ payload: string }>;

  const same = new Map<string, boolean>();
  const fromThisOccupant = (generation: string): boolean => {
    if (generation === input.generation) return true;
    let known = same.get(generation);
    if (known === undefined) {
      try {
        known = !!input.isRegisteredOccupantGeneration?.(nodeId, generation)
          && !!input.isOccupantContinuedByAdoption?.(nodeId, generation);
      } catch {
        known = false;
      }
      same.set(generation, known);
    }
    return known;
  };

  let earliest: CompactSignal | null = null;
  for (const row of rows) {
    let parsed: { activity?: { eventAt?: unknown; generation?: unknown } };
    try {
      parsed = JSON.parse(row.payload) as { activity?: { eventAt?: unknown; generation?: unknown } };
    } catch {
      continue;
    }
    const observedAt = typeof parsed.activity?.eventAt === "string" ? Date.parse(parsed.activity.eventAt) : NaN;
    const generation = parsed.activity?.generation;
    if (!(observedAt >= input.sinceMs) || typeof generation !== "string" || !fromThisOccupant(generation)) continue;
    if (!earliest || observedAt < earliest.observedAt) {
      earliest = { observedAt, generation };
    }
  }
  return earliest;
}

/**
 * Create the Antigravity `compactSignalSince` callback for `ClaudeCompactionEnforcer`.
 *
 * Pairs `Stop(TERMINAL_CUSTOM_HOOK)` with `CHECKPOINT` (`status: "DONE"`) evidence from
 * `transcript_full.jsonl` (or `conversations/<id>.db`), so:
 * - `compactSignalGate` is actively armed (never silently releasing recovery without confirmation),
 * - `Stop(TERMINAL_CUSTOM_HOOK)` alone WITHOUT a `CHECKPOINT(DONE)` NEVER releases recovery,
 * - When both `Stop(TERMINAL_CUSTOM_HOOK)` and `CHECKPOINT(DONE)` are present, confirmation
 *   succeeds immediately with the paired timestamp.
 */
export function createAntigravityCompactSignalSince(deps: {
  db: Database.Database;
  resolveSessionContext: (sessionName: string) => { sessionId: string | null; transcriptPath: string | null };
  isRegisteredOccupantGeneration?: (nodeId: string, generation: string) => boolean;
  isOccupantContinuedByAdoption?: (nodeId: string, generation: string) => boolean;
  homeDir?: string;
}): CompactSignalSince {
  return (sessionName, sinceMs, generation) => {
    const stop = findAntigravityCompactStop(deps.db, {
      sessionName,
      sinceMs,
      generation,
      isRegisteredOccupantGeneration: deps.isRegisteredOccupantGeneration,
      isOccupantContinuedByAdoption: deps.isOccupantContinuedByAdoption,
    });
    if (!stop) return null;
    const ctx = deps.resolveSessionContext(sessionName);
    const evidence = antigravityCompactEvidenceSince(ctx.transcriptPath, sinceMs, {
      sessionId: ctx.sessionId,
      homeDir: deps.homeDir,
    });
    if (evidence.state !== "compacted") return null;
    return {
      observedAt: Math.max(stop.observedAt, evidence.observedAt),
      generation: stop.generation,
    };
  };
}
