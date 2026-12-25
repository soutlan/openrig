// Fail-closed Antigravity resume pre-checks and legacy ResumeAdapter.
//
// Interactive `agy --conversation <id>` silently creates a fresh conversation
// when `<id>.db` is missing and silently executes tools in the conversation's
// previous workspace when launched from a different `cwd`. Both must be blocked
// fail-closed before anything is dispatched to tmux.

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { ResumeResult } from "./claude-resume.js";
import {
  ANTIGRAVITY_RESUME_TYPE,
  canonicalizeAntigravityCwd,
  isValidAntigravityUuid,
  type AntigravitySeatLauncher,
} from "./antigravity-launch.js";
import {
  compileAntigravitySettingsPermissions,
  mapAntigravityPermissionPolicy,
  readAntigravitySeatPermissions,
  type AntigravitySeatPermissionsRecord,
} from "../domain/antigravity-permissions.js";
import {
  defaultAntigravityProjectionFsOps,
  materializeAntigravityHooksJson,
  materializeAntigravitySeatAgent,
  resolveAntigravitySeatStoragePaths,
  type AntigravitySeatIdentity,
} from "./antigravity-projection.js";

export { type ResumeResult };

const MAX_METADATA_BLOB_BYTES = 1024 * 1024;
const TRAJECTORY_WORKSPACES_FIELD = 1;
const WORKSPACE_URI_FIELD = 1;
const TRAJECTORY_SESSION_ID_FIELD = 6;
const TRAJECTORY_WORKSPACE_URIS_FIELD = 7;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export interface AntigravityResumeCheckInput {
  conversationId: string;
  cwd: string;
  /** Defaults to os.homedir(). Override in tests so real ~/.gemini is never read. */
  homeDir?: string;
}

export type AntigravityResumeCheckResult =
  | {
      ok: true;
      dbPath: string;
      workspacePaths: string[];
    }
  | {
      ok: false;
      code:
        | "invalid_conversation_id"
        | "missing_conversation_db"
        | "invalid_conversation_db"
        | "conversation_id_mismatch"
        | "workspace_unreadable"
        | "workspace_mismatch";
      recovery: "retry_fresh" | "attention_required";
      missingConversation?: true;
      message: string;
    };

/** Length-delimited protobuf field reader (varints and fixed fields skipped). */
export function decodeProtoLengthDelimitedFields(bytes: Uint8Array): Array<[number, Uint8Array]> {
  const fields: Array<[number, Uint8Array]> = [];
  let offset = 0;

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

  while (offset < bytes.length) {
    const key = readVarint();
    const wire = key % 8;
    const field = Math.floor(key / 8);
    if (wire === 0) {
      readVarint();
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else if (wire === 2) {
      const length = readVarint();
      if (offset + length > bytes.length) throw new Error("Truncated field");
      fields.push([field, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else {
      throw new Error(`Unsupported wire type ${wire}`);
    }
  }
  if (offset > bytes.length) throw new Error("Truncated field");
  return fields;
}

/** Decode sessionId and workspace URIs from `trajectory_metadata_blob.data`. */
export function decodeTrajectoryOwnership(blob: Uint8Array): {
  sessionId?: string;
  workspaceUris: string[];
} | null {
  try {
    let sessionId: string | undefined;
    const workspaceUris: string[] = [];
    for (const [field, value] of decodeProtoLengthDelimitedFields(blob)) {
      if (field === TRAJECTORY_SESSION_ID_FIELD && sessionId === undefined) {
        const decoded = utf8Decoder.decode(value).trim();
        if (decoded.length > 0) sessionId = decoded;
      } else if (field === TRAJECTORY_WORKSPACES_FIELD) {
        for (const [nestedField, nestedValue] of decodeProtoLengthDelimitedFields(value)) {
          if (nestedField !== WORKSPACE_URI_FIELD) continue;
          const uri = utf8Decoder.decode(nestedValue).trim();
          if (uri.length > 0) workspaceUris.push(uri);
        }
      } else if (field === TRAJECTORY_WORKSPACE_URIS_FIELD) {
        const uri = utf8Decoder.decode(value).trim();
        if (uri.length > 0) workspaceUris.push(uri);
      }
    }
    return { sessionId, workspaceUris };
  } catch {
    return null;
  }
}

/** Parse workspace URIs from `conversation_summaries.workspace_uris` (JSON array or delimited text). */
export function parseSummaryWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          .map((entry) => entry.trim());
      }
    } catch {
      return [];
    }
  }
  if (trimmed.startsWith("file://") || nodePath.isAbsolute(trimmed)) {
    return trimmed
      .split(/[\r\n,]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

function uriOrPathToCanonicalPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let localPath: string;
  if (trimmed.startsWith("file://")) {
    try {
      localPath = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  } else if (nodePath.isAbsolute(trimmed)) {
    localPath = trimmed;
  } else {
    return null;
  }
  const canonical = canonicalizeAntigravityCwd(localPath);
  return nodePath.sep === "\\" ? canonical.toLowerCase() : canonical;
}

type ConversationDbOwnershipRead =
  | { status: "recorded"; sessionId?: string; workspaceUris: string[] }
  | { status: "no_metadata" }
  | { status: "unreadable"; reason: string };

function readConversationDbOwnership(dbPath: string, fileSize: number): ConversationDbOwnershipRead {
  if (fileSize === 0) {
    return { status: "unreadable", reason: "conversation database is empty (0 bytes)" };
  }
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 100");
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob' LIMIT 1")
      .get() as { name?: string } | undefined;
    if (!tableRow?.name) {
      return { status: "unreadable", reason: "missing trajectory_metadata_blob table" };
    }
    const rows = db
      .prepare("SELECT data, length(data) AS byte_len FROM trajectory_metadata_blob LIMIT 2")
      .all() as Array<{ data?: unknown; byte_len?: unknown }>;
    if (rows.length === 0) {
      return { status: "no_metadata" };
    }
    if (rows.length > 1) {
      return { status: "unreadable", reason: "multiple trajectory_metadata_blob rows" };
    }
    const byteLen = typeof rows[0]?.byte_len === "number" ? rows[0].byte_len : -1;
    const data = rows[0]?.data;
    if (!(data instanceof Uint8Array) || byteLen < 0 || byteLen > MAX_METADATA_BLOB_BYTES || data.byteLength > MAX_METADATA_BLOB_BYTES) {
      return { status: "unreadable", reason: "invalid or oversized trajectory_metadata_blob payload" };
    }
    const decoded = decodeTrajectoryOwnership(data);
    if (!decoded) {
      return { status: "unreadable", reason: "corrupt trajectory_metadata_blob protobuf payload" };
    }
    return { status: "recorded", sessionId: decoded.sessionId, workspaceUris: decoded.workspaceUris };
  } catch (error) {
    return { status: "unreadable", reason: (error as Error).message };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on readonly handle
    }
  }
}

function readSummaryDbWorkspaceUris(summariesDbPath: string, conversationId: string): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(summariesDbPath);
  } catch {
    return [];
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return [];

  let db: Database.Database | undefined;
  try {
    db = new Database(summariesDbPath, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 100");
    const row = db
      .prepare("SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
      .get(conversationId) as { workspace_uris?: unknown } | undefined;
    return parseSummaryWorkspaceUris(row?.workspace_uris);
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on readonly handle
    }
  }
}

/**
 * Fail-closed pre-check before launching `agy --conversation <id>`:
 * 1. `<homeDir>/.gemini/antigravity-cli/conversations/<id>.db` must exist as a regular non-symlink file.
 * 2. Its recorded workspace URI (`conversations/<id>.db` or `conversation_summaries.db`) must match
 *    `realpath(cwd)`.
 */
export function verifyAntigravityResumeTarget(
  input: AntigravityResumeCheckInput,
): AntigravityResumeCheckResult {
  const conversationId = input.conversationId.trim();
  if (!isValidAntigravityUuid(conversationId)) {
    return {
      ok: false,
      code: "invalid_conversation_id",
      recovery: "attention_required",
      message: "Antigravity resume refused: conversation ID is not a valid UUID.",
    };
  }

  const homeDir = input.homeDir ?? os.homedir();
  const agyRoot = nodePath.join(homeDir, ".gemini", "antigravity-cli");
  const dbPath = nodePath.join(agyRoot, "conversations", `${conversationId}.db`);

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        ok: false,
        code: "missing_conversation_db",
        recovery: "retry_fresh",
        missingConversation: true,
        message: "Antigravity resume refused: the persisted conversation database does not exist.",
      };
    }
    return {
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
      message: `Antigravity resume refused: conversation database could not be inspected (${(error as Error).message}).`,
    };
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
      message: "Antigravity resume refused: conversation database must be a regular non-symlink file.",
    };
  }

  const dbOwnership = readConversationDbOwnership(dbPath, stat.size);
  if (dbOwnership.status === "unreadable") {
    return {
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
      message: `Antigravity resume refused: conversation database could not be verified (${dbOwnership.reason}).`,
    };
  }
  if (dbOwnership.status === "recorded" && dbOwnership.sessionId && dbOwnership.sessionId !== conversationId) {
    return {
      ok: false,
      code: "conversation_id_mismatch",
      recovery: "attention_required",
      message: "Antigravity resume refused: conversation database metadata belongs to a different conversation ID.",
    };
  }

  // When the conversation DB itself records workspace URIs, treat them as strictly authoritative:
  // never fall back to or merge with conversation_summaries.db (prevents cross-workspace resume).
  const recordedUris = dbOwnership.status === "recorded" && dbOwnership.workspaceUris.length > 0
    ? dbOwnership.workspaceUris
    : readSummaryDbWorkspaceUris(nodePath.join(agyRoot, "conversation_summaries.db"), conversationId);
  const workspacePaths = [...new Set(
    recordedUris
      .map(uriOrPathToCanonicalPath)
      .filter((entry): entry is string => entry !== null),
  )];

  if (workspacePaths.length === 0) {
    return {
      ok: false,
      code: "workspace_unreadable",
      recovery: "attention_required",
      message: "Antigravity resume refused: recorded workspace URI could not be read from conversation metadata.",
    };
  }

  const targetCwdRaw = canonicalizeAntigravityCwd(input.cwd);
  const targetCwd = nodePath.sep === "\\" ? targetCwdRaw.toLowerCase() : targetCwdRaw;

  if (!workspacePaths.includes(targetCwd)) {
    return {
      ok: false,
      code: "workspace_mismatch",
      recovery: "attention_required",
      message: `Antigravity resume refused: conversation belongs to a different workspace (${workspacePaths.join(", ")}) than seat cwd (${targetCwd}).`,
    };
  }

  return { ok: true, dbPath, workspacePaths };
}

export interface AntigravityResumeAdapterOpts {
  homeDir?: string;
  openrigHome?: string;
  agentsDir?: string;
  nodeExecutable?: string;
  resolveSeatIdentity?: (nodeId: string) => AntigravitySeatIdentity | null;
}

export class AntigravityResumeAdapter {
  private readonly homeDir?: string;
  private readonly openrigHome?: string;
  private readonly agentsDir?: string;
  private readonly nodeExecutable?: string;
  private readonly resolveSeatIdentity?: (nodeId: string) => AntigravitySeatIdentity | null;

  constructor(
    private readonly launcher: AntigravitySeatLauncher,
    homeDirOrOpts?: string | AntigravityResumeAdapterOpts,
  ) {
    if (typeof homeDirOrOpts === "string" || homeDirOrOpts === undefined) {
      this.homeDir = homeDirOrOpts;
    } else {
      this.homeDir = homeDirOrOpts.homeDir;
      this.openrigHome = homeDirOrOpts.openrigHome;
      this.agentsDir = homeDirOrOpts.agentsDir;
      this.nodeExecutable = homeDirOrOpts.nodeExecutable;
      this.resolveSeatIdentity = homeDirOrOpts.resolveSeatIdentity;
    }
  }

  canResume(resumeType: string | null, resumeToken: string | null): boolean {
    return resumeType === ANTIGRAVITY_RESUME_TYPE && !!resumeToken;
  }

  async resume(
    tmuxSessionName: string,
    resumeType: string | null,
    resumeToken: string | null,
    cwd: string,
    model?: string | null,
    resolvedPosture?: "floor" | "full_bypass" | "auto",
    effort?: string | null,
    launchWrapper?: readonly string[],
    opts?: { nodeId?: string; generation?: string; agentName?: string; permissionMode?: string },
  ): Promise<ResumeResult> {
    if (!this.canResume(resumeType, resumeToken)) {
      return { ok: false, code: "no_resume", message: "Antigravity resume not available" };
    }

    const conversationId = resumeToken!.trim();
    const check = verifyAntigravityResumeTarget({
      conversationId,
      cwd,
      homeDir: this.homeDir,
    });
    if (!check.ok) {
      return {
        ok: false,
        code: check.recovery,
        message: check.message,
      };
    }

    const seatIdentity = opts?.nodeId ? this.resolveSeatIdentity?.(opts.nodeId) ?? null : null;
    const paths = resolveAntigravitySeatStoragePaths({
      openrigHome: this.openrigHome,
      stateRoot: this.launcher.stateRoot,
      agentsDir: this.agentsDir,
      seatIdentity,
      sessionName: tmuxSessionName,
    });

    let stored: AntigravitySeatPermissionsRecord | null = null;
    try {
      stored = readAntigravitySeatPermissions(paths.permissionsPath);
    } catch (error) {
      return { ok: false, code: "attention_required", message: (error as Error).message };
    }

    let effectivePosture = resolvedPosture;
    let effectivePermissionMode = opts?.permissionMode;
    if (!effectivePermissionMode && stored?.mode) {
      const mapped = mapAntigravityPermissionPolicy({ explicitMode: stored.mode });
      effectivePosture = mapped.launchPosture;
      effectivePermissionMode = mapped.permissionMode;
    }

    let permissions: ReturnType<typeof compileAntigravitySettingsPermissions>;
    try {
      permissions = compileAntigravitySettingsPermissions({
        openrigHome: this.openrigHome,
        seatRules: stored?.rules ?? null,
        homeDir: this.homeDir,
      });
    } catch (error) {
      return { ok: false, code: "attention_required", message: (error as Error).message };
    }

    let agentName: string;
    try {
      const fsOps = defaultAntigravityProjectionFsOps();
      if (!fsOps.exists(paths.hooksPath)) {
        materializeAntigravityHooksJson({
          targetHooksPath: paths.hooksPath,
          nodeExecutable: this.nodeExecutable,
          fsOps,
        });
      }
      const agent = materializeAntigravitySeatAgent({
        paths,
        inheritMcp: stored?.mcp !== "none",
        homeDir: this.homeDir,
        fsOps,
      });
      agentName = opts?.agentName?.trim() || agent.agentName;
    } catch (error) {
      return {
        ok: false,
        code: "resume_failed",
        message: `Antigravity resume failed: could not materialize per-seat --agent definition (${(error as Error).message}).`,
      };
    }

    const outcome = await this.launcher.launch({
      sessionName: tmuxSessionName,
      cwd,
      seatRoot: paths.seatRoot,
      model,
      effort,
      launchPosture: effectivePosture,
      permissionMode: effectivePermissionMode,
      permissions,
      agentName,
      launchWrapper,
      nodeId: opts?.nodeId,
      generation: opts?.generation,
      conversationId,
    });
    if (!outcome.ok) {
      return {
        ok: false,
        code:
          outcome.reason === "timeout" || outcome.reason === "login_required" || outcome.reason === "trust_gate" || outcome.reason === "conversation_mismatch"
            ? "attention_required"
            : "resume_failed",
        message: outcome.reason === "send_failed" ? outcome.message : `Antigravity resume failed: ${outcome.message}`,
        ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
        ...(outcome.appliedLaunch ? { appliedLaunch: outcome.appliedLaunch } : {}),
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
      };
    }

    if (outcome.conversationId !== conversationId) {
      return {
        ok: false,
        code: "attention_required",
        message: "Antigravity resume failed: agy is ready but reported a different conversation UUID.",
        appliedLaunch: outcome.appliedLaunch,
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
      };
    }

    return {
      ok: true,
      appliedLaunch: outcome.appliedLaunch,
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    };
  }
}
