import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import {
  AntigravityResumeAdapter,
  verifyAntigravityResumeTarget,
} from "../src/adapters/antigravity-resume.js";
import {
  ANTIGRAVITY_RESUME_TYPE,
  ANTIGRAVITY_STATUSLINE_SOURCE,
  AntigravitySeatLauncher,
  type AntigravitySeatLauncherDeps,
} from "../src/adapters/antigravity-launch.js";
import { AntigravityRuntimeAdapter } from "../src/adapters/antigravity-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

const CONV_ID = "f0c9d661-3a72-4d91-8a11-1234567890ab";

function encodeVarint(value: number): number[] {
  const bytes: number[] = [];
  let n = value;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  bytes.push(n);
  return bytes;
}

function encodeLengthDelimited(fieldNumber: number, payload: Uint8Array): Uint8Array {
  const key = encodeVarint(fieldNumber * 8 + 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(key.length + len.length + payload.length);
  out.set(key, 0);
  out.set(len, key.length);
  out.set(payload, key.length + len.length);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function buildTrajectoryMetadataBlob(opts: { sessionId?: string; workspaceUris?: string[] }): Buffer {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  if (opts.sessionId) {
    chunks.push(encodeLengthDelimited(6, encoder.encode(opts.sessionId)));
  }
  for (const uri of opts.workspaceUris ?? []) {
    const nested = encodeLengthDelimited(1, encoder.encode(uri));
    chunks.push(encodeLengthDelimited(1, nested));
    chunks.push(encodeLengthDelimited(7, encoder.encode(uri)));
  }
  return Buffer.from(concatBytes(chunks));
}

function writeConversationDb(
  homeDir: string,
  conversationId: string,
  opts: { sessionId?: string; workspaceUris?: string[]; skipBlob?: boolean },
): string {
  const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${conversationId}.db`);
  fs.rmSync(dbPath, { force: true });
  const db = new Database(dbPath);
  try {
    db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
    if (!opts.skipBlob) {
      db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)")
        .run(buildTrajectoryMetadataBlob({ sessionId: opts.sessionId, workspaceUris: opts.workspaceUris }));
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function writeSummariesDb(homeDir: string, conversationId: string, workspaceUris: string): void {
  const agyDir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(agyDir, { recursive: true });
  const db = new Database(path.join(agyDir, "conversation_summaries.db"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)");
    db.prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)")
      .run(conversationId, workspaceUris);
  } finally {
    db.close();
  }
}

describe("Antigravity fail-closed resume pre-checks", () => {
  let tmpDir: string;
  let homeDir: string;
  let workspaceA: string;
  let workspaceB: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-resume-test-"));
    homeDir = path.join(tmpDir, "home");
    workspaceA = path.join(tmpDir, "workspace-a");
    workspaceB = path.join(tmpDir, "workspace-b");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("refuses resume loudly with retry_fresh + missingConversation when <id>.db does not exist", async () => {
    const check = verifyAntigravityResumeTarget({
      conversationId: CONV_ID,
      cwd: workspaceA,
      homeDir,
    });
    expect(check).toMatchObject({
      ok: false,
      code: "missing_conversation_db",
      recovery: "retry_fresh",
      missingConversation: true,
    });

    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const tmux = {
      hasSession: vi.fn(async () => true),
      getPanePid: vi.fn(async () => 4000),
      getPaneCommand: vi.fn(async () => "zsh"),
      sendShellCommand,
      capturePaneContent: vi.fn(async () => ""),
    } as unknown as TmuxAdapter;

    const fsOps: AntigravitySeatLauncherDeps["fsOps"] = {
      readFile: (p) => fs.readFileSync(p, "utf8"),
      writeFile: (p, c) => fs.writeFileSync(p, c, "utf8"),
      exists: (p) => fs.existsSync(p),
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      realpath: (p) => fs.realpathSync(p),
    };
    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps,
      stateRoot: path.join(tmpDir, "state"),
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => path.join(tmpDir, "sidecar.json"),
    });
    const adapter = new AntigravityRuntimeAdapter({ tmux, fsOps, launcher, homeDir });
    const resumeAdapter = new AntigravityResumeAdapter(launcher, homeDir);

    const binding: NodeBinding = {
      id: "b1", nodeId: "n1", attachmentType: "tmux", tmuxSession: "lead@demo",
      tmuxWindow: null, tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null,
      updatedAt: "", cwd: workspaceA,
    };

    const launchRes = await adapter.launchHarness(binding, { name: "lead@demo", resumeToken: CONV_ID });
    expect(launchRes).toMatchObject({ ok: false, recovery: "retry_fresh", missingConversation: true });

    const resumeRes = await resumeAdapter.resume("lead@demo", ANTIGRAVITY_RESUME_TYPE, CONV_ID, workspaceA);
    expect(resumeRes).toMatchObject({ ok: false, code: "retry_fresh" });
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("rejects symlinked <id>.db files fail-closed", () => {
    const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    const realDb = writeConversationDb(homeDir, "11111111-1111-4111-8111-111111111111", {
      sessionId: CONV_ID,
      workspaceUris: [pathToFileURL(fs.realpathSync(workspaceA)).href],
    });
    fs.symlinkSync(realDb, path.join(convDir, `${CONV_ID}.db`));

    const check = verifyAntigravityResumeTarget({
      conversationId: CONV_ID,
      cwd: workspaceA,
      homeDir,
    });
    expect(check).toMatchObject({
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
    });
  });

  it("refuses cross-workspace resume when conversation URI points to a different workspace", async () => {
    writeConversationDb(homeDir, CONV_ID, {
      sessionId: CONV_ID,
      workspaceUris: [pathToFileURL(fs.realpathSync(workspaceA)).href],
    });

    const check = verifyAntigravityResumeTarget({
      conversationId: CONV_ID,
      cwd: workspaceB,
      homeDir,
    });
    expect(check).toMatchObject({
      ok: false,
      code: "workspace_mismatch",
      recovery: "attention_required",
    });

    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const tmux = { sendShellCommand } as unknown as TmuxAdapter;
    const fsOps: AntigravitySeatLauncherDeps["fsOps"] = {
      readFile: (p) => fs.readFileSync(p, "utf8"),
      writeFile: (p, c) => fs.writeFileSync(p, c, "utf8"),
      exists: (p) => fs.existsSync(p),
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    };
    const launcher = new AntigravitySeatLauncher({
      tmux, fsOps, stateRoot: path.join(tmpDir, "state"),
      collectorScriptPath: "/opt/collector.cjs", contextSidecarPath: () => path.join(tmpDir, "sidecar.json"),
    });
    const resumeAdapter = new AntigravityResumeAdapter(launcher, homeDir);
    const res = await resumeAdapter.resume("lead@demo", ANTIGRAVITY_RESUME_TYPE, CONV_ID, workspaceB);
    expect(res).toMatchObject({ ok: false, code: "attention_required" });
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("fails closed when workspace metadata is unreadable or session ID contradicts requested conversation", () => {
    writeConversationDb(homeDir, CONV_ID, { skipBlob: true });
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceA, homeDir })).toMatchObject({
      ok: false,
      code: "workspace_unreadable",
      recovery: "attention_required",
    });

    writeConversationDb(homeDir, CONV_ID, {
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceUris: [pathToFileURL(fs.realpathSync(workspaceA)).href],
    });
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceA, homeDir })).toMatchObject({
      ok: false,
      code: "conversation_id_mismatch",
      recovery: "attention_required",
    });
  });

  it("refuses corrupt, empty, multi-row, or contradictory <id>.db even when conversation_summaries.db matches cwd", () => {
    const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    const dbPath = path.join(convDir, `${CONV_ID}.db`);
    const workspaceBUri = pathToFileURL(fs.realpathSync(workspaceB)).href;
    const workspaceAUri = pathToFileURL(fs.realpathSync(workspaceA)).href;
    writeSummariesDb(homeDir, CONV_ID, JSON.stringify([workspaceBUri]));

    // 1. Zero-byte conversation DB must fail closed.
    fs.writeFileSync(dbPath, Buffer.alloc(0));
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceB, homeDir })).toMatchObject({
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
    });

    // 2. Non-SQLite garbage conversation DB must fail closed.
    fs.writeFileSync(dbPath, "not a sqlite database at all", "utf8");
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceB, homeDir })).toMatchObject({
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
    });

    // 3. Valid SQLite DB missing trajectory_metadata_blob table must fail closed.
    fs.rmSync(dbPath, { force: true });
    const missingTableDb = new Database(dbPath);
    try {
      missingTableDb.exec("CREATE TABLE other_table (id INTEGER)");
    } finally {
      missingTableDb.close();
    }
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceB, homeDir })).toMatchObject({
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
    });

    // 4. Valid SQLite DB with corrupt protobuf payload must fail closed.
    fs.rmSync(dbPath, { force: true });
    const corruptProtoDb = new Database(dbPath);
    try {
      corruptProtoDb.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
      corruptProtoDb.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(Buffer.from([0x0a, 0xff, 0xff]));
    } finally {
      corruptProtoDb.close();
    }
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceB, homeDir })).toMatchObject({
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
    });

    // 5. Valid SQLite DB with multiple metadata rows must fail closed.
    fs.rmSync(dbPath, { force: true });
    const multiRowDb = new Database(dbPath);
    try {
      multiRowDb.exec("CREATE TABLE trajectory_metadata_blob (data BLOB)");
      const blob = buildTrajectoryMetadataBlob({ sessionId: CONV_ID, workspaceUris: [workspaceBUri] });
      multiRowDb.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(blob);
      multiRowDb.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(blob);
    } finally {
      multiRowDb.close();
    }
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceB, homeDir })).toMatchObject({
      ok: false,
      code: "invalid_conversation_db",
      recovery: "attention_required",
    });

    // 6. Valid DB recording workspace A must win over contradictory summary pointing to workspace B.
    writeConversationDb(homeDir, CONV_ID, {
      sessionId: CONV_ID,
      workspaceUris: [workspaceAUri],
    });
    expect(verifyAntigravityResumeTarget({ conversationId: CONV_ID, cwd: workspaceB, homeDir })).toMatchObject({
      ok: false,
      code: "workspace_mismatch",
      recovery: "attention_required",
    });
  });

  it("allows resume when regular DB + canonical realpath(cwd) match via trajectory blob or conversation_summaries.db", async () => {
    const symlinkWorkspace = path.join(tmpDir, "symlink-to-a");
    fs.symlinkSync(workspaceA, symlinkWorkspace);

    // Match via trajectory_metadata_blob even when cwd is a symlink to the same realpath.
    writeConversationDb(homeDir, CONV_ID, {
      sessionId: CONV_ID,
      workspaceUris: [pathToFileURL(fs.realpathSync(workspaceA)).href],
    });
    const okFromBlob = verifyAntigravityResumeTarget({
      conversationId: CONV_ID,
      cwd: symlinkWorkspace,
      homeDir,
    });
    expect(okFromBlob.ok).toBe(true);

    // Match via conversation_summaries.db when blob is absent.
    writeConversationDb(homeDir, CONV_ID, { skipBlob: true });
    writeSummariesDb(homeDir, CONV_ID, JSON.stringify([pathToFileURL(fs.realpathSync(workspaceA)).href]));
    const okFromSummary = verifyAntigravityResumeTarget({
      conversationId: CONV_ID,
      cwd: workspaceA,
      homeDir,
    });
    expect(okFromSummary.ok).toBe(true);

    // Full AntigravityResumeAdapter round-trip dispatches --conversation <id> and verifies sidecar UUID.
    const sidecarPath = path.join(tmpDir, "lead@demo.json");
    const startedAt = "2026-12-25T10:10:00.000Z";
    const sendShellCommand = vi.fn(async () => {
      fs.writeFileSync(sidecarPath, JSON.stringify({
        source: ANTIGRAVITY_STATUSLINE_SOURCE,
        conversation_id: CONV_ID,
        session_id: CONV_ID,
        session_name: "lead@demo",
        occupant_generation: "gen-2",
        agent_state: "idle",
        sampled_at: "2026-12-25T10:10:01.000Z",
      }), "utf8");
      return { ok: true as const };
    });
    const tmux = {
      hasSession: vi.fn(async () => true),
      getPanePid: vi.fn(async () => 5000),
      getPaneCommand: vi.fn(async () => "agy"),
      sendShellCommand,
      capturePaneContent: vi.fn(async () => ""),
    } as unknown as TmuxAdapter;
    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps: {
        readFile: (p) => fs.readFileSync(p, "utf8"),
        writeFile: (p, c) => fs.writeFileSync(p, c, "utf8"),
        exists: (p) => fs.existsSync(p),
        mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        realpath: (p) => fs.realpathSync(p),
      },
      stateRoot: path.join(tmpDir, "state"),
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => sidecarPath,
      listProcesses: async () => [
        { pid: 5000, ppid: 1, pgid: 5000, tpgid: 5001, command: "zsh", executableName: "zsh", startedAt: "2026-12-25T10:09:00.000Z" },
        { pid: 5001, ppid: 5000, pgid: 5001, tpgid: 5001, command: `agy --no-server --conversation ${CONV_ID}`, executableName: "agy", startedAt },
      ],
      pollMs: 5,
      maxWaitMs: 500,
    });
    const resumeAdapter = new AntigravityResumeAdapter(launcher, homeDir);
    const result = await resumeAdapter.resume(
      "lead@demo", ANTIGRAVITY_RESUME_TYPE, CONV_ID, workspaceA, "gemini-4-neon", "auto", "high", undefined, { generation: "gen-2" },
    );
    expect(result.ok).toBe(true);
    expect(sendShellCommand).toHaveBeenCalledTimes(1);
    const launchedCmd = sendShellCommand.mock.calls[0]?.[1] ?? "";
    expect(launchedCmd).toContain("'--no-server'");
    expect(launchedCmd).toContain(`'--conversation' '${CONV_ID}'`);
  });
});
