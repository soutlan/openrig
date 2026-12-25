import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_DB_STATUS_DONE,
  ANTIGRAVITY_DB_STEP_CHECKPOINT,
  ANTIGRAVITY_DB_STEP_USER_INPUT,
  antigravityCompactEvidenceSince,
  createAntigravityCompactSignalSince,
  decodeProtobufTimestampMs,
  decodeStepMetadataCreatedAtMs,
  decodeUserInputIsCompactCommand,
  findAntigravityCompactStop,
  isCompactCommandContent,
  resolveAntigravityConversationDbPath,
  resolveAntigravityTranscriptPath,
} from "../src/domain/antigravity-compact-evidence.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = Math.floor(value);
  while (v >= 0x80) {
    bytes.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(field: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
}

function encodeVarintField(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(field << 3), encodeVarint(value)]);
}

function encodeTimestamp(ms: number): Buffer {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return Buffer.concat([
    encodeVarintField(1, seconds),
    ...(nanos > 0 ? [encodeVarintField(2, nanos)] : []),
  ]);
}

function encodeStepMetadata(ms: number): Buffer {
  return encodeLengthDelimited(1, encodeTimestamp(ms));
}

function encodeUserInputPayload(text: string, opts?: { viaItems?: boolean; embeddedMetadataMs?: number }): Buffer {
  const userInputMsg = opts?.viaItems
    ? encodeLengthDelimited(1, encodeLengthDelimited(1, Buffer.from(text, "utf8")))
    : encodeLengthDelimited(2, Buffer.from(text, "utf8"));
  const parts: Buffer[] = [encodeLengthDelimited(19, userInputMsg)];
  if (opts?.embeddedMetadataMs !== undefined) {
    parts.push(encodeLengthDelimited(5, encodeStepMetadata(opts.embeddedMetadataMs)));
  }
  return Buffer.concat(parts);
}

function encodeTrajectoryMetadataBlob(sessionId: string): Buffer {
  return encodeLengthDelimited(6, Buffer.from(sessionId, "utf8"));
}

const UUID_A = "11111111-2222-3333-4444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("antigravityCompactEvidenceSince and CHECKPOINT confirmation (ticket 014)", () => {
  let root: string;
  let homeDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agy-compact-evidence-"));
    homeDir = join(root, "home");
    mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeTranscript(uuid: string, records: unknown[], filename = "transcript_full.jsonl"): string {
    const file = join(homeDir, ".gemini", "antigravity-cli", "brain", uuid, ".system_generated", "logs", filename);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    return file;
  }

  function writeConversationDb(
    uuid: string,
    opts: {
      cascadeId?: string;
      metadataSessionId?: string;
      steps: Array<{
        idx: number;
        stepType: number;
        status: number;
        metadata?: Buffer | null;
        stepPayload?: Buffer | null;
      }>;
    },
  ): string {
    const dbPath = resolveAntigravityConversationDbPath(uuid, { homeDir })!;
    mkdirSync(dirname(dbPath), { recursive: true });
    rmSync(dbPath, { force: true });
    const db = new BetterSqlite3(dbPath);
    try {
      db.exec(`
        CREATE TABLE trajectory_meta (
          trajectory_id TEXT,
          cascade_id TEXT,
          trajectory_type INTEGER,
          source INTEGER
        );
        CREATE TABLE trajectory_metadata_blob (
          id INTEGER PRIMARY KEY,
          data BLOB
        );
        CREATE TABLE steps (
          idx INTEGER PRIMARY KEY,
          step_type INTEGER NOT NULL,
          status INTEGER NOT NULL,
          metadata BLOB,
          step_payload BLOB
        );
      `);
      db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)").run("traj-1", opts.cascadeId ?? uuid);
      if (opts.metadataSessionId !== undefined) {
        db.prepare("INSERT INTO trajectory_metadata_blob VALUES (1, ?)").run(
          encodeTrajectoryMetadataBlob(opts.metadataSessionId),
        );
      }
      const insertStep = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");
      for (const step of opts.steps) {
        insertStep.run(step.idx, step.stepType, step.status, step.metadata ?? null, step.stepPayload ?? null);
      }
    } finally {
      db.close();
    }
    return dbPath;
  }

  it("resolves canonical transcript and conversation DB paths only for valid UUIDs", () => {
    expect(resolveAntigravityTranscriptPath(UUID_A, homeDir)).toBe(
      join(homeDir, ".gemini", "antigravity-cli", "brain", UUID_A, ".system_generated", "logs", "transcript_full.jsonl"),
    );
    expect(resolveAntigravityTranscriptPath("../escape", homeDir)).toBeNull();
    expect(resolveAntigravityConversationDbPath(UUID_A, { homeDir })).toBe(
      join(homeDir, ".gemini", "antigravity-cli", "conversations", `${UUID_A}.db`),
    );
    expect(resolveAntigravityConversationDbPath("not-a-uuid", { homeDir })).toBeNull();
  });

  it("confirms USER_INPUT('/compact') + CHECKPOINT(DONE) in transcript_full.jsonl including whole-second precision and sibling transcript.jsonl", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.450Z");
    const fullPath = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:50:00Z", content: "hello" },
      // Whole-second ISO matches sinceMs in same second (clamped to sinceMs).
      { step_index: 5, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:00:00Z", content: "/compact" },
      { step_index: 6, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T10:00:02Z", content: "summary" },
    ]);
    const compactPath = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:50:00Z", content: "hello" },
    ], "transcript.jsonl");

    expect(antigravityCompactEvidenceSince(fullPath, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "compacted",
      observedAt: Date.parse("2026-12-25T10:00:02.000Z"),
    });
    // Passing sibling compact transcript.jsonl upgrades transparently to transcript_full.jsonl.
    expect(antigravityCompactEvidenceSince(compactPath, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "compacted",
      observedAt: Date.parse("2026-12-25T10:00:02.000Z"),
    });
  });

  it("reports ran_without_boundary when USER_INPUT('/compact') has no DONE CHECKPOINT, and not_run when only older checkpoints exist", () => {
    const sinceMs = Date.parse("2026-12-25T10:05:00.000Z");
    const noBoundary = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:00:00Z", content: "earlier" },
      { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:05:02Z", content: "/compact" },
      { step_index: 2, type: "CHECKPOINT", status: "RUNNING", created_at: "2026-12-25T10:05:03Z" },
    ]);
    expect(antigravityCompactEvidenceSince(noBoundary, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "ran_without_boundary",
      observedAt: Date.parse("2026-12-25T10:05:02.000Z"),
    });

    const olderOnly = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:55:00Z", content: "/compact" },
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T09:55:05Z" },
      { step_index: 2, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:06:00Z", content: "ordinary turn" },
    ]);
    expect(antigravityCompactEvidenceSince(olderOnly, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "not_run",
    });
  });

  it("fails closed on symlinked transcript, brain/<other-uuid> mismatch, placeholder paths, and truncated tails", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.000Z");

    // 1. Mismatched conversation UUID in brain/<uuid> path.
    const otherTranscript = writeTranscript(UUID_B, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:00:01Z", content: "/compact" },
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T10:00:02Z" },
    ]);
    const mismatch = antigravityCompactEvidenceSince(otherTranscript, sinceMs, { sessionId: UUID_A, homeDir });
    expect(mismatch.state).toBe("unknown");
    if (mismatch.state === "unknown") expect(mismatch.detail).toContain(UUID_B);

    // 2. Symlinked transcript_full.jsonl -> rejected fail-closed.
    const realFile = join(root, "real-transcript.jsonl");
    writeFileSync(realFile, [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:00:01Z", content: "/compact" }),
      JSON.stringify({ step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T10:00:02Z" }),
    ].join("\n") + "\n");
    const symlinkPath = join(homeDir, ".gemini", "antigravity-cli", "brain", UUID_A, ".system_generated", "logs", "transcript_full.jsonl");
    mkdirSync(dirname(symlinkPath), { recursive: true });
    symlinkSync(realFile, symlinkPath);
    const symResult = antigravityCompactEvidenceSince(symlinkPath, sinceMs, { sessionId: UUID_A, homeDir });
    expect(symResult.state).toBe("unknown");
    if (symResult.state === "unknown") expect(symResult.detail).toMatch(/symlink/i);

    // 3. Placeholder path without UUID -> unknown.
    const placeholder = join(homeDir, ".gemini", "antigravity-cli", "brain", ".system_generated", "logs", "transcript_full.jsonl");
    expect(antigravityCompactEvidenceSince(placeholder, sinceMs, { sessionId: UUID_A, homeDir }).state).toBe("unknown");

    // 4. Tail smaller than window since `sinceMs` -> unknown (never not_run).
    const pad = "x".repeat(400);
    const tailRecords: unknown[] = [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:58:00Z", content: "early" },
      { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T10:00:01Z", content: "/compact" },
      { step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T10:00:02Z" },
    ];
    for (let i = 0; i < 10; i++) {
      tailRecords.push({
        step_index: 10 + i,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(sinceMs + 60_000 + i * 1000).toISOString(),
        content: pad,
      });
    }
    const bigPath = writeTranscript(UUID_B, tailRecords);
    const tailResult = antigravityCompactEvidenceSince(bigPath, sinceMs, { sessionId: UUID_B, homeDir, maxBytes: 1024 });
    expect(tailResult.state).toBe("unknown");
    if (tailResult.state === "unknown") expect(tailResult.detail).toMatch(/tail does not reach back/i);
  });

  it("supports allowNativeAutoCheckpoint without false-matching a same-second timestamp older than sinceMs", () => {
    const sinceMs = Date.parse("2026-12-25T10:00:00.500Z");
    const sameSecondBefore = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:50:00Z", content: "hello" },
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T10:00:00Z" },
    ]);
    expect(antigravityCompactEvidenceSince(sameSecondBefore, sinceMs, {
      sessionId: UUID_A,
      homeDir,
      allowNativeAutoCheckpoint: true,
    })).toEqual({ state: "not_run" });

    const strictlyAfter = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:50:00Z", content: "hello" },
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T10:00:01Z" },
    ]);
    expect(antigravityCompactEvidenceSince(strictlyAfter, sinceMs, {
      sessionId: UUID_A,
      homeDir,
      allowNativeAutoCheckpoint: true,
    })).toEqual({
      state: "compacted",
      observedAt: Date.parse("2026-12-25T10:00:01.000Z"),
    });
  });

  it("falls back to read-only conversations/<id>.db (step_type 14 + step_type 23, status 3) and validates protobuf, ownership, symlinks, and size bounds", () => {
    const sinceMs = Date.parse("2026-12-25T11:00:00.000Z");
    const earlyMs = sinceMs - 30_000;
    const compactCmdMs = sinceMs + 1_200;
    const checkpointMs = sinceMs + 3_500;

    // Protobuf decoder unit checks.
    expect(decodeProtobufTimestampMs(encodeTimestamp(checkpointMs))).toBe(checkpointMs);
    expect(decodeStepMetadataCreatedAtMs(encodeStepMetadata(compactCmdMs))).toBe(compactCmdMs);
    expect(decodeUserInputIsCompactCommand(encodeUserInputPayload("/compact"))).toBe(true);
    expect(decodeUserInputIsCompactCommand(encodeUserInputPayload("/compact", { viaItems: true }))).toBe(true);
    expect(decodeUserInputIsCompactCommand(encodeUserInputPayload("continue work"))).toBe(false);

    // DB fallback works when transcript_full.jsonl does not exist.
    const dbPath = writeConversationDb(UUID_A, {
      metadataSessionId: UUID_A,
      steps: [
        { idx: 0, stepType: ANTIGRAVITY_DB_STEP_USER_INPUT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: encodeStepMetadata(earlyMs), stepPayload: encodeUserInputPayload("hi") },
        { idx: 1, stepType: ANTIGRAVITY_DB_STEP_USER_INPUT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: null, stepPayload: encodeUserInputPayload("/compact", { embeddedMetadataMs: compactCmdMs }) },
        { idx: 2, stepType: ANTIGRAVITY_DB_STEP_CHECKPOINT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: encodeStepMetadata(checkpointMs) },
      ],
    });
    expect(antigravityCompactEvidenceSince(null, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "compacted",
      observedAt: checkpointMs,
    });

    // Oversized DB rejected cleanly by maxDbBytes.
    const oversized = antigravityCompactEvidenceSince(null, sinceMs, {
      sessionId: UUID_A,
      homeDir,
      maxDbBytes: 128,
    });
    expect(oversized.state).toBe("unknown");
    if (oversized.state === "unknown") expect(oversized.detail).toMatch(/size bound/i);

    // Symlinked DB rejected fail-closed.
    const symlinkDb = join(root, "symlink-conv.db");
    symlinkSync(dbPath, symlinkDb);
    const symDbRes = antigravityCompactEvidenceSince(null, sinceMs, {
      sessionId: UUID_A,
      conversationDbPath: symlinkDb,
    });
    expect(symDbRes.state).toBe("unknown");
    if (symDbRes.state === "unknown") expect(symDbRes.detail).toMatch(/symlink/i);

    // Mismatched cascade_id rejected fail-closed.
    const wrongCascadeDb = writeConversationDb(UUID_B, {
      cascadeId: UUID_A,
      metadataSessionId: UUID_B,
      steps: [
        { idx: 0, stepType: ANTIGRAVITY_DB_STEP_USER_INPUT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: encodeStepMetadata(compactCmdMs), stepPayload: encodeUserInputPayload("/compact") },
        { idx: 1, stepType: ANTIGRAVITY_DB_STEP_CHECKPOINT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: encodeStepMetadata(checkpointMs) },
      ],
    });
    const wrongCascade = antigravityCompactEvidenceSince(null, sinceMs, {
      sessionId: UUID_B,
      conversationDbPath: wrongCascadeDb,
    });
    expect(wrongCascade.state).toBe("unknown");
    if (wrongCascade.state === "unknown") expect(wrongCascade.detail).toMatch(/cascade_id/i);

    // Mismatched trajectory_metadata_blob rejected fail-closed.
    const wrongBlobDb = writeConversationDb(UUID_B, {
      cascadeId: UUID_B,
      metadataSessionId: UUID_A,
      steps: [
        { idx: 0, stepType: ANTIGRAVITY_DB_STEP_USER_INPUT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: encodeStepMetadata(compactCmdMs), stepPayload: encodeUserInputPayload("/compact") },
        { idx: 1, stepType: ANTIGRAVITY_DB_STEP_CHECKPOINT, status: ANTIGRAVITY_DB_STATUS_DONE, metadata: encodeStepMetadata(checkpointMs) },
      ],
    });
    const wrongBlob = antigravityCompactEvidenceSince(null, sinceMs, {
      sessionId: UUID_B,
      conversationDbPath: wrongBlobDb,
    });
    expect(wrongBlob.state).toBe("unknown");
    if (wrongBlob.state === "unknown") expect(wrongBlob.detail).toMatch(/metadata belongs to/i);
  });

  it("pairs Stop(TERMINAL_CUSTOM_HOOK) with CHECKPOINT(DONE) and NEVER releases on Stop alone", () => {
    const db = createAllMigrationsTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const rig = rigRepo.createRig("demo");
      const node = rigRepo.addNode(rig.id, "dev.agy", { role: "worker", runtime: "antigravity" });
      const sess = sessionRegistry.registerSession(node.id, "dev-agy@demo");
      sessionRegistry.updateStatus(sess.id, "running");

      const sinceMs = Date.parse("2026-12-25T12:00:00.000Z");
      const stopAt = Date.parse("2026-12-25T12:00:04.000Z");
      const checkpointAt = Date.parse("2026-12-25T12:00:05.000Z");

      const transcriptPath = writeTranscript(UUID_A, [
        { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T11:55:00Z", content: "work" },
      ]);

      const signalSince = createAntigravityCompactSignalSince({
        db,
        homeDir,
        resolveSessionContext: () => ({ sessionId: UUID_A, transcriptPath }),
      });

      const insertActivity = (activity: Record<string, unknown>, createdAt = "2026-12-25 12:00:04") => {
        db.prepare(
          "INSERT INTO events (type, rig_id, node_id, payload, created_at) VALUES ('agent.activity', ?, ?, ?, ?)",
        ).run(rig.id, node.id, JSON.stringify({ activity }), createdAt);
      };

      // Non-hook Stop (TERMINAL_END_TURN) does not match.
      insertActivity({
        rawEvent: "Stop",
        rawSubtype: "TERMINAL_END_TURN",
        state: "idle",
        generation: "gen-agy-1",
        eventAt: new Date(stopAt).toISOString(),
      });
      expect(findAntigravityCompactStop(db, { sessionName: "dev-agy@demo", sinceMs, generation: "gen-agy-1" })).toBeNull();

      // Stop(TERMINAL_CUSTOM_HOOK) for another generation does not match.
      insertActivity({
        rawEvent: "Stop",
        rawSubtype: "TERMINAL_CUSTOM_HOOK",
        state: "idle",
        generation: "gen-other",
        eventAt: new Date(stopAt).toISOString(),
      });
      expect(findAntigravityCompactStop(db, { sessionName: "dev-agy@demo", sinceMs, generation: "gen-agy-1" })).toBeNull();

      // Stop(TERMINAL_CUSTOM_HOOK) for THIS generation arrives, WITHOUT CHECKPOINT(DONE):
      // findAntigravityCompactStop sees it, but createAntigravityCompactSignalSince MUST return null!
      insertActivity({
        rawEvent: "Stop",
        rawSubtype: "TERMINAL_CUSTOM_HOOK",
        state: "idle",
        generation: "gen-agy-1",
        eventAt: new Date(stopAt).toISOString(),
      });
      expect(findAntigravityCompactStop(db, { sessionName: "dev-agy@demo", sinceMs, generation: "gen-agy-1" })).toEqual({
        observedAt: stopAt,
        generation: "gen-agy-1",
      });
      expect(signalSince("dev-agy@demo", sinceMs, "gen-agy-1")).toBeNull();

      // Once transcript_full.jsonl records USER_INPUT("/compact") + CHECKPOINT(DONE), paired confirmation succeeds!
      writeTranscript(UUID_A, [
        { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T11:55:00Z", content: "work" },
        { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T12:00:02Z", content: "/compact" },
        { step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T12:00:05Z" },
      ]);
      expect(signalSince("dev-agy@demo", sinceMs, "gen-agy-1")).toEqual({
        observedAt: checkpointAt,
        generation: "gen-agy-1",
      });
    } finally {
      db.close();
    }
  });

  // PR #5 P1-1 regression: agy wraps recorded USER_INPUT content in <USER_REQUEST>...</USER_REQUEST>
  // followed by <ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>. Both JSONL and SQLite fallback readers
  // must recognize wrapped and raw /compact while still rejecting prose that mentions /compact.
  it("recognizes agy <USER_REQUEST>-wrapped /compact in both transcript_full.jsonl and SQLite fallback (P1-1)", () => {
    const wrappedBare = [
      "<USER_REQUEST>",
      "/compact",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-25T12:00:02+02:00.",
      "</ADDITIONAL_METADATA>",
    ].join("\n");
    const wrappedAttributed = '<USER_REQUEST source="tui">\n  /compact keep backlog\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ok</ADDITIONAL_METADATA>';
    const wrappedNonCompact = "<USER_REQUEST>\nPlease run /compact after tests pass\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ok</ADDITIONAL_METADATA>";
    const wrappedOtherCommand = "<USER_REQUEST>\n/compact-plan\n</USER_REQUEST>";
    const unclosedTag = "<USER_REQUEST>\n/compact";

    expect(isCompactCommandContent(wrappedBare)).toBe(true);
    expect(isCompactCommandContent(wrappedAttributed)).toBe(true);
    expect(isCompactCommandContent("/compact")).toBe(true);
    expect(isCompactCommandContent(wrappedNonCompact)).toBe(false);
    expect(isCompactCommandContent(wrappedOtherCommand)).toBe(false);
    expect(isCompactCommandContent(unclosedTag)).toBe(false);

    // 1. Primary JSONL transcript with wrapped /compact (and no SQLite DB at all).
    const sinceMs = Date.parse("2026-12-25T12:00:00.000Z");
    const checkpointAt = Date.parse("2026-12-25T12:00:05.000Z");
    const transcriptPath = writeTranscript(UUID_A, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T11:55:00Z", content: wrappedNonCompact },
      { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T12:00:02Z", content: wrappedBare },
      { step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T12:00:05Z" },
    ]);
    expect(antigravityCompactEvidenceSince(transcriptPath, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "compacted",
      observedAt: checkpointAt,
    });

    // Non-compact wrapped prompt + CHECKPOINT does NOT satisfy managed /compact confirmation.
    const nonCompactTranscript = writeTranscript(UUID_B, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T11:55:00Z", content: "hi" },
      { step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T12:00:02Z", content: wrappedNonCompact },
      { step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-25T12:00:05Z" },
    ]);
    expect(antigravityCompactEvidenceSince(nonCompactTranscript, sinceMs, { sessionId: UUID_B, homeDir })).toEqual({
      state: "not_run",
    });

    // 2. SQLite fallback with wrapped /compact inside protobuf user_response and items.
    expect(decodeUserInputIsCompactCommand(encodeUserInputPayload(wrappedBare))).toBe(true);
    expect(decodeUserInputIsCompactCommand(encodeUserInputPayload(wrappedAttributed, { viaItems: true }))).toBe(true);
    expect(decodeUserInputIsCompactCommand(encodeUserInputPayload(wrappedNonCompact))).toBe(false);

    const dbPath = resolveAntigravityConversationDbPath(UUID_A, { homeDir })!;
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new BetterSqlite3(dbPath);
    try {
      db.exec(`
        CREATE TABLE trajectory_meta (cascade_id TEXT);
        CREATE TABLE trajectory_metadata_blob (data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      `);
      db.prepare("INSERT INTO trajectory_meta (cascade_id) VALUES (?)").run(UUID_A);
      db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(encodeTrajectoryMetadataBlob(UUID_A));
      db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
        0, ANTIGRAVITY_DB_STEP_USER_INPUT, ANTIGRAVITY_DB_STATUS_DONE, encodeStepMetadata(sinceMs - 5_000), encodeUserInputPayload(wrappedNonCompact),
      );
      db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
        1, ANTIGRAVITY_DB_STEP_USER_INPUT, ANTIGRAVITY_DB_STATUS_DONE, encodeStepMetadata(sinceMs + 2_000), encodeUserInputPayload(wrappedBare),
      );
      db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
        2, ANTIGRAVITY_DB_STEP_CHECKPOINT, ANTIGRAVITY_DB_STATUS_DONE, encodeStepMetadata(checkpointAt), Buffer.alloc(0),
      );
    } finally {
      db.close();
    }
    const missingTranscript = resolveAntigravityTranscriptPath(UUID_A, homeDir)!;
    rmSync(missingTranscript, { force: true });
    expect(antigravityCompactEvidenceSince(missingTranscript, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "compacted",
      observedAt: checkpointAt,
    });
  });

  // PR #5 P3-1 regression: non-null empty or timestamp-less steps.metadata still falls back to
  // size-bounded steps.step_payload embedded metadata timestamp on both earliestRow and CHECKPOINT.
  it("falls back to step_payload timestamp when steps.metadata is non-null but lacks created_at (P3-1)", () => {
    const sinceMs = Date.parse("2026-12-25T13:00:00.000Z");
    const earlyMs = sinceMs - 15_000;
    const compactMs = sinceMs + 1_000;
    const checkpointMs = sinceMs + 2_500;

    const timestampLessMetadata = encodeVarintField(9, 1);
    const checkpointPayloadWithEmbeddedTs = encodeLengthDelimited(5, encodeStepMetadata(checkpointMs));

    writeConversationDb(UUID_A, {
      metadataSessionId: UUID_A,
      steps: [
        {
          idx: 0,
          stepType: ANTIGRAVITY_DB_STEP_USER_INPUT,
          status: ANTIGRAVITY_DB_STATUS_DONE,
          metadata: Buffer.alloc(0),
          stepPayload: encodeUserInputPayload("early", { embeddedMetadataMs: earlyMs }),
        },
        {
          idx: 1,
          stepType: ANTIGRAVITY_DB_STEP_USER_INPUT,
          status: ANTIGRAVITY_DB_STATUS_DONE,
          metadata: timestampLessMetadata,
          stepPayload: encodeUserInputPayload("/compact", { embeddedMetadataMs: compactMs }),
        },
        {
          idx: 2,
          stepType: ANTIGRAVITY_DB_STEP_CHECKPOINT,
          status: ANTIGRAVITY_DB_STATUS_DONE,
          metadata: timestampLessMetadata,
          stepPayload: checkpointPayloadWithEmbeddedTs,
        },
      ],
    });

    expect(antigravityCompactEvidenceSince(null, sinceMs, { sessionId: UUID_A, homeDir })).toEqual({
      state: "compacted",
      observedAt: checkpointMs,
    });
  });
});
