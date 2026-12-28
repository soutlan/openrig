import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { codexCompactEvidenceSince } from "../src/domain/codex-compact-evidence.js";
import {
  reportCodexEarlyNativeCompaction,
  reportCodexMissingRecap,
  reportCodexUnconfirmedCompaction,
} from "../src/domain/codex-compaction-notice.js";
import {
  createCodexCompactionRuntimeSpec,
  resolveCodexDurableRecapPath,
  verifyCodexDurableRecap,
} from "../src/domain/codex-compaction-spec.js";
import { CompactionEnforcerRegistry } from "../src/domain/compaction-enforcer-registry.js";
import { writeSeatRecapAt } from "../src/domain/context-packs/seat-recap-store.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { classifyPaneActivity, readInputBox, SessionTransport } from "../src/domain/session-transport.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { compactionRoutes } from "../src/routes/compaction.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const CODEX_IDLE_PANE = [
  "• Ready.",
  "",
  "› \x1b[2mAsk Codex to do anything\x1b[0m",
  "",
  "  gpt-6.3-astra medium · /tmp/workspace",
  "  ? for shortcuts                                         15% context left",
].join("\n");

const CODEX_RUNNING_PANE = [
  "• Working (12s • esc to interrupt)",
  "",
  "› \x1b[2mAsk Codex to do anything\x1b[0m",
  "",
  "  gpt-6.3-astra medium · /tmp/workspace",
  "  ? for shortcuts                                         15% context left",
].join("\n");

const CODEX_PERMISSION_PANE = [
  "Would you like to run the following command?",
  "$ rm -rf ./build",
  "› 1. Yes, proceed (y)",
  "  2. No, and tell Codex what to do differently (esc)",
  "Press enter to confirm or esc to cancel",
].join("\n");

const CODEX_DRAFT_PANE = [
  "• Ready.",
  "",
  "› \x1b[0mfinish investigating the build failure",
  "",
  "  gpt-6.3-astra medium · /tmp/workspace",
  "  ? for shortcuts                                         15% context left",
].join("\n");

interface Harness {
  db: Database.Database;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  queueRepo: QueueRepository;
  settingsStore: SettingsStore;
  usageStore: ContextUsageStore;
  transport: SessionTransport;
  enforcer: ClaudeCompactionEnforcer;
  registry: CompactionEnforcerRegistry;
  sentTexts: string[];
  homeDir: string;
  topologyRoot: string;
  workspaceDir: string;
  codexNodeId: string;
  claudeNodeId: string;
  parentSession: string;
  codexSession: string;
  claudeSession: string;
  rolloutPath: string;
  conversationId: string;
  setPane: (pane: string) => void;
  setStyledPaneOverride: (pane: string | null) => void;
  setNow: (ms: number) => void;
  advance: (ms: number) => void;
  getNow: () => number;
  writeRecap: (body: string) => string;
  appendRollout: (record: unknown) => void;
  recreateEnforcer: (daemonInstance?: string) => ClaudeCompactionEnforcer;
}

function makeHarness(opts?: {
  codexEnabled?: boolean;
  codexThreshold?: number;
  claudeEnabled?: boolean;
  claudeThreshold?: number;
  deliverOverDraft?: boolean;
  compactSignalWaitMs?: number;
  lateCompactSignalWatchMs?: number;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), "codex-compaction-010-"));
  const homeDir = join(root, "openrig-home");
  const topologyRoot = join(root, "topology");
  const workspaceDir = join(root, "workspace");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(topologyRoot, "rigs", "demo-rig"), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const db = createAllMigrationsTestDb();
  const eventBus = new EventBus(db);
  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);
  const queueRepo = new QueueRepository(db, eventBus, { validateRig: () => true });

  const rig = rigRepo.createRig("demo-rig");
  const lead = rigRepo.addNode(rig.id, "lead.coord", { role: "coordinator", runtime: "claude-code", cwd: workspaceDir });
  const leadSession = sessionRegistry.registerSession(lead.id, "lead-coord@demo-rig");
  sessionRegistry.updateStatus(leadSession.id, "running");
  sessionRegistry.updateBinding(lead.id, { tmuxSession: "lead-coord@demo-rig" });

  const codex = rigRepo.addNode(rig.id, "dev.codex", { role: "worker", runtime: "codex", cwd: workspaceDir });
  const codexSess = sessionRegistry.registerSession(codex.id, "dev-codex@demo-rig");
  const conversationId = "019da540-310c-7593-b013-623965f204e2";
  sessionRegistry.updateResumeToken(codexSess.id, "codex_thread_id", conversationId, "hook");
  sessionRegistry.updateStatus(codexSess.id, "running");
  sessionRegistry.updateBinding(codex.id, { tmuxSession: "dev-codex@demo-rig", tmuxPane: "%2" });
  // Set lead-coord@demo-rig as delegating parent so notices resolve to an agent recipient without needing human registry.
  rigRepo.addEdge(rig.id, lead.id, codex.id, "delegates_to");

  const claude = rigRepo.addNode(rig.id, "dev.claude", { role: "worker", runtime: "claude-code", cwd: workspaceDir });
  const claudeSess = sessionRegistry.registerSession(claude.id, "dev-claude@demo-rig");
  sessionRegistry.updateResumeToken(claudeSess.id, "claude_id", "claude-sid-1", "hook");
  sessionRegistry.updateStatus(claudeSess.id, "running");
  sessionRegistry.updateBinding(claude.id, { tmuxSession: "dev-claude@demo-rig", tmuxPane: "%3" });

  const settingsStore = new SettingsStore(join(homeDir, "config.json"));
  settingsStore.set("topology.root", topologyRoot);
  if (opts?.codexEnabled !== undefined) settingsStore.set("policies.codex_compaction.enabled", String(opts.codexEnabled));
  if (opts?.codexThreshold !== undefined) settingsStore.set("policies.codex_compaction.threshold_percent", String(opts.codexThreshold));
  if (opts?.claudeEnabled !== undefined) settingsStore.set("policies.claude_compaction.enabled", String(opts.claudeEnabled));
  if (opts?.claudeThreshold !== undefined) settingsStore.set("policies.claude_compaction.threshold_percent", String(opts.claudeThreshold));

  const usageStore = new ContextUsageStore(db, { stateDir: homeDir });
  const sentTexts: string[] = [];
  let paneContent = CODEX_IDLE_PANE;
  let styledPaneOverride: string | null = null;
  let nowMs = Date.parse("2026-12-25T12:00:00.000Z");
  const sleep = async (ms: number) => { nowMs += ms; };

  const tmuxAdapter = {
    hasSession: async () => true,
    readWindow: async () => null,
    probeSession: async () => ({ state: "present" as const }),
    sendText: async (_target: string, text: string, _beforeInput?: () => void, sendOpts?: { beforePaste?: (pane: string) => Promise<void> }) => {
      if (sendOpts?.beforePaste) {
        try {
          await sendOpts.beforePaste("%2");
        } catch (err) {
          const e = err as { code?: string; message?: string; inputReadFailure?: unknown };
          return { ok: false as const, code: e.code ?? "draft_input_busy", message: e.message ?? "held", inputIssued: false, ...(e.inputReadFailure ? { inputReadFailure: e.inputReadFailure } : {}) };
        }
      }
      sentTexts.push(text);
      return { ok: true as const };
    },
    sendKeys: async () => ({ ok: true as const }),
    capturePaneContent: async (_target: string, _lines?: number, capOpts?: { escapeSequences?: boolean }) => {
      const effective = capOpts?.escapeSequences ? (styledPaneOverride ?? paneContent) : paneContent;
      return capOpts?.escapeSequences ? effective : effective.replace(/\x1b\[[0-9;]*m/g, "");
    },
    getPaneCursorPosition: async () => {
      const effective = styledPaneOverride ?? paneContent;
      return {
        x: effective === CODEX_DRAFT_PANE ? 40 : 2,
        y: 2,
        width: 120,
        height: 40,
      };
    },
    captureComposerSnapshot: async () => {
      const effective = styledPaneOverride ?? paneContent;
      return {
        pane: "%2",
        content: effective.replace(/\x1b\[[0-9;]*m/g, ""),
        cursorX: effective === CODEX_DRAFT_PANE ? 40 : 2,
        cursorY: 2,
        width: 120,
        height: 40,
      };
    },
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [],
    startPipePane: async () => ({ ok: true as const }),
    stopPipePane: async () => ({ ok: true as const }),
    getPanePid: async () => null,
    getPaneCommand: async () => null,
  } as unknown as TmuxAdapter;

  const transport = new SessionTransport({
    db,
    rigRepo,
    sessionRegistry,
    tmuxAdapter,
    deliverOverDraft: () => opts?.deliverOverDraft ?? true,
    now: () => new Date(nowMs),
    sleep,
    waitForIdlePollMs: 1,
  });

  const rolloutPath = join(root, `rollout-${conversationId}.jsonl`);
  writeFileSync(
    rolloutPath,
    `${JSON.stringify({ timestamp: new Date(nowMs - 60_000).toISOString(), type: "session_meta", payload: { id: conversationId, session_id: conversationId } })}\n`,
    "utf8",
  );

  const buildCodexEnforcer = (daemonInstance?: string) => new ClaudeCompactionEnforcer(settingsStore, transport, {
    spec: createCodexCompactionRuntimeSpec(),
    openrigHome: homeDir,
    daemonInstance,
    now: () => nowMs,
    sleep,
    compactSignalSince: () => null,
    compactTranscriptEvidence: (p, sinceMs, sid) => codexCompactEvidenceSince(p, sinceMs, { sessionId: sid }),
    compactSignalWaitMs: opts?.compactSignalWaitMs ?? 30_000,
    lateCompactSignalWatchMs: opts?.lateCompactSignalWatchMs ?? 300_000,
    compactSendIdleWaitMs: 50,
    postCompactSendWaitMs: 50,
    resolveOccupantGeneration: (s) => (s === "dev-codex@demo-rig" ? "gen-codex-1" : "gen-claude-1"),
    onNativeCompactedBeforePrep: (sessionName, info) => reportCodexEarlyNativeCompaction(db, queueRepo, sessionName, info),
    onMissingRecap: (sessionName, info) => reportCodexMissingRecap(db, queueRepo, sessionName, info),
    onUnconfirmedCompaction: (sessionName, info) => reportCodexUnconfirmedCompaction(db, queueRepo, sessionName, info),
  });

  const codexEnforcer = buildCodexEnforcer("daemon-1");
  const claudeEnforcer = new ClaudeCompactionEnforcer(settingsStore, transport, {
    openrigHome: homeDir,
    daemonInstance: "daemon-1",
    now: () => nowMs,
    sleep,
    resolveOccupantGeneration: () => "gen-claude-1",
  });
  const registry = new CompactionEnforcerRegistry([
    ["claude-code", claudeEnforcer],
    ["codex", codexEnforcer],
  ]);

  const recapPath = resolveCodexDurableRecapPath("dev-codex@demo-rig", settingsStore)!.recapPath;

  return {
    db,
    rigRepo,
    sessionRegistry,
    queueRepo,
    settingsStore,
    usageStore,
    transport,
    enforcer: codexEnforcer,
    registry,
    sentTexts,
    homeDir,
    topologyRoot,
    workspaceDir,
    codexNodeId: codex.id,
    claudeNodeId: claude.id,
    parentSession: "lead-coord@demo-rig",
    codexSession: "dev-codex@demo-rig",
    claudeSession: "dev-claude@demo-rig",
    rolloutPath,
    conversationId,
    setPane: (pane) => { paneContent = pane; },
    setStyledPaneOverride: (pane) => { styledPaneOverride = pane; },
    setNow: (ms) => { nowMs = ms; },
    advance: (ms) => { nowMs += ms; },
    getNow: () => nowMs,
    writeRecap: (body) => {
      writeSeatRecapAt({ topologyRoot, rig: "demo-rig", seat: "dev-codex", content: body });
      return recapPath;
    },
    appendRollout: (record) => {
      appendFileSync(rolloutPath, `${JSON.stringify(record)}\n`, "utf8");
    },
    recreateEnforcer: (daemonInstance = "daemon-2") => buildCodexEnforcer(daemonInstance),
  };
}

function validRecapBody(marker: string): string {
  return [
    "# Seat Recap — dev-codex@demo-rig",
    "",
    "## Queue ownership",
    "- Claimed and actively owned by `dev-codex@demo-rig`: `qitem-assign-1` (in-progress, keep with current owner).",
    "",
    "## Current assignment and blockers",
    "- Implementing Codex pre-compaction preparation; no external blockers.",
    "",
    "## Decisions, with reasons",
    "- Use durable SeatRecapStore `RECAP.md` so recovery survives compaction and daemon restarts.",
    "",
    "## Artifact paths",
    "- `/tmp/workspace/artifact.md`",
    "",
    "## Next action",
    "- Reconcile `qitem-assign-1`, finish verification, and hand off once.",
    "",
    marker,
  ].join("\n");
}

describe("Codex pre-compaction preparation (ticket 010)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function setup(opts?: Parameters<typeof makeHarness>[0]): Harness {
    const h = makeHarness(opts);
    cleanups.push(() => {
      h.db.close();
      rmSync(dirname(h.homeDir), { recursive: true, force: true });
    });
    return h;
  }

  it("selects the active Codex model on each poll and retains limits after restart", async () => {
    const h = setup({ codexEnabled: true });
    const sample = { nodeId: h.codexNodeId, sessionName: h.codexSession, cwd: h.workspaceDir,
      runtime: "codex", usedPercentage: 99, transcriptPath: h.rolloutPath, sessionId: h.conversationId };
    h.settingsStore.set("policies.codex_compaction.models.model-a.threshold_tokens", "501");
    h.settingsStore.set("policies.codex_compaction.models.model-b.threshold_tokens", "500");
    const enforcer = h.recreateEnforcer();
    expect(await enforcer.maybeAutoCompact({ ...sample, model: "model-a", usedTokens: 500 })).toMatchObject({ reason: "below_threshold" });
    expect(await enforcer.maybeAutoCompact({ ...sample, model: "model-b", usedTokens: null })).toMatchObject({ reason: "no_usage_data" });
    expect(h.sentTexts).toHaveLength(0);
    await enforcer.maybeAutoCompact({ ...sample, model: "model-b", usedTokens: 500, usedPercentage: 2 });
    expect(h.sentTexts[0]).toContain("500 tokens (limit 500 tokens, model scope, file)");
  });

  it("defaults Codex compaction off with independent 85% threshold separate from Claude policy", async () => {
    const h = setup({ claudeEnabled: true, claudeThreshold: 70 });
    expect(h.settingsStore.resolveCodexCompactionPolicy()).toMatchObject({
      enabled: false,
      thresholdPercent: 85,
      liveConversationMaxDelayMinutes: 0,
    });
    // Claude enabled at 70% does NOT trigger Codex at 90%.
    const disabled = await h.registry.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 90,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });
    expect(disabled).toEqual({ triggered: false, reason: "disabled" });
    expect(h.sentTexts).toHaveLength(0);

    // Enabling Codex at 85% does not trigger at 84%, and triggers at 85%.
    h.settingsStore.set("policies.codex_compaction.enabled", "true");
    const below = await h.registry.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 84,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });
    expect(below).toEqual({ triggered: false, reason: "below_threshold" });

    // Custom threshold (e.g. 75% via env override) takes effect independently of Claude.
    vi.stubEnv("OPENRIG_POLICIES_CODEX_COMPACTION_THRESHOLD_PERCENT", "75");
    expect(h.settingsStore.resolveCodexCompactionPolicy().thresholdPercent).toBe(75);
    expect(h.settingsStore.resolveClaudeCompactionPolicy().thresholdPercent).toBe(70);
    const aboveCustom = await h.registry.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 76,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });
    expect(aboveCustom).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(1);
    expect(h.sentTexts[0]).toContain("rig context recap-write --file");
    expect(h.sentTexts[0]).toContain("configured Codex threshold is 75%");
  });

  it("computes usage against the active Codex model's usable context window and skips stopped Codex seats", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    const codexHomeParent = join(dirname(h.homeDir), "codex-user-home");
    const codexDotDir = join(codexHomeParent, ".codex");
    mkdirSync(codexDotDir, { recursive: true });
    const nowIso = new Date().toISOString();

    // Model A: effective usable window 258,400 -> 220,000 / 258,400 = 85%.
    const threadA = "019da540-0000-7000-8000-00000000000a";
    const rolloutA = join(codexDotDir, `rollout-${threadA}.jsonl`);
    writeFileSync(rolloutA, [
      JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id: threadA } }),
      JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 215_000, output_tokens: 5_000, total_tokens: 220_000 },
            model_context_window: 258_400,
          },
        },
      }),
    ].join("\n") + "\n");

    // Model B: effective usable window 950,000 -> same 220,000 tokens is only 23%.
    const threadB = "019da540-0000-7000-8000-00000000000b";
    const rolloutB = join(codexDotDir, `rollout-${threadB}.jsonl`);
    writeFileSync(rolloutB, [
      JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id: threadB } }),
      JSON.stringify({
        timestamp: nowIso,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 215_000, output_tokens: 5_000, total_tokens: 220_000 },
            model_context_window: 950_000,
          },
        },
      }),
    ].join("\n") + "\n");

    const nativeDb = new BetterSqlite3(join(codexDotDir, "state_5.sqlite"));
    try {
      nativeDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)");
      nativeDb.prepare("INSERT INTO threads VALUES (?, ?)").run(threadA, rolloutA);
      nativeDb.prepare("INSERT INTO threads VALUES (?, ?)").run(threadB, rolloutB);
    } finally {
      nativeDb.close();
    }

    const codexUsageStore = new ContextUsageStore(h.db, { stateDir: h.homeDir, codexHomeDir: codexHomeParent });
    const usageA = codexUsageStore.readCodexAndNormalize({ threadId: threadA, sessionName: h.codexSession });
    const usageB = codexUsageStore.readCodexAndNormalize({ threadId: threadB, sessionName: h.codexSession });
    expect(usageA.usedPercentage).toBe(85);
    expect(usageA.contextWindowSize).toBe(258_400);
    expect(usageB.usedPercentage).toBe(23);
    expect(usageB.contextWindowSize).toBe(950_000);

    // ContextMonitor must NOT trigger compaction for a stopped Codex seat even when usage >= 85%.
    h.db.prepare("UPDATE sessions SET resume_token = ?, status = 'stopped' WHERE node_id = ?").run(threadA, h.codexNodeId);
    const monitor = new ContextMonitor(h.db, codexUsageStore, undefined, h.registry);
    await monitor.pollOnce();
    expect(h.sentTexts).toHaveLength(0);
  });

  it("verifies durable RECAP.md strictly against attempt, occupant, conversation, regular file, and addressability", () => {
    const h = setup({ codexEnabled: true });
    const recapPath = resolveCodexDurableRecapPath(h.codexSession, h.settingsStore)!.recapPath;
    const spec = createCodexCompactionRuntimeSpec();
    const marker = spec.buildMarker!({
      attemptId: "att-1",
      sessionName: h.codexSession,
      occupantGeneration: "gen-codex-1",
      sessionId: h.conversationId,
    });

    // Missing file -> false
    expect(verifyCodexDurableRecap({
      recapPath, marker, attemptId: "att-1", sessionName: h.codexSession,
      occupantGeneration: "gen-codex-1", sessionId: h.conversationId,
    })).toBe(false);

    // Prior recap without current attempt marker -> false
    h.writeRecap("# Old Recap\n\n## Decisions, with reasons\n- Old\n");
    expect(verifyCodexDurableRecap({
      recapPath, marker, attemptId: "att-1", sessionName: h.codexSession,
      occupantGeneration: "gen-codex-1", sessionId: h.conversationId,
    })).toBe(false);

    // Valid recap published via SeatRecapStore -> true
    h.writeRecap(validRecapBody(marker));
    expect(verifyCodexDurableRecap({
      recapPath, marker, attemptId: "att-1", sessionName: h.codexSession,
      occupantGeneration: "gen-codex-1", sessionId: h.conversationId,
      currentSessionId: h.conversationId,
    })).toBe(true);

    // Different current conversation id -> false
    expect(verifyCodexDurableRecap({
      recapPath, marker, attemptId: "att-1", sessionName: h.codexSession,
      occupantGeneration: "gen-codex-1", sessionId: h.conversationId,
      currentSessionId: "different-thread",
    })).toBe(false);

    // Symlink at RECAP.md -> rejected
    const targetFile = join(dirname(h.homeDir), "outside.md");
    writeFileSync(targetFile, validRecapBody(marker), "utf8");
    unlinkSync(recapPath);
    symlinkSync(targetFile, recapPath);
    expect(verifyCodexDurableRecap({
      recapPath, marker, attemptId: "att-1", sessionName: h.codexSession,
      occupantGeneration: "gen-codex-1", sessionId: h.conversationId,
    })).toBe(false);
  });

  it("defers prep and /compact on active turn, pending permission prompt, and non-empty composer, then runs full cycle once", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85, deliverOverDraft: true });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 87,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };

    // 1. Active turn defers prep without interrupting.
    h.setPane(CODEX_RUNNING_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(0);

    // 2. Pending permission prompt defers prep without interrupting.
    h.setPane(CODEX_PERMISSION_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(0);

    // 3. Idle seat receives prep prompt once.
    h.setPane(CODEX_IDLE_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(1);
    const prepState = h.enforcer.getPreparationState(h.codexSession)!;
    expect(prepState.status).toBe("waiting");
    expect(prepState.mapPath).toBe(resolveCodexDurableRecapPath(h.codexSession, h.settingsStore)!.recapPath);

    // 4. Before RECAP.md is published, /compact is NOT sent.
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "preparation_pending" });
    expect(h.sentTexts).toHaveLength(1);

    // 5. Seat publishes verified RECAP.md.
    h.writeRecap(validRecapBody(prepState.marker));

    // 6. Active turn defers /compact without re-prepping.
    h.setPane(CODEX_RUNNING_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(1);

    // 7. Pending permission prompt defers /compact without re-prepping.
    h.setPane(CODEX_PERMISSION_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(1);

    // 8a. Non-empty composer refuses during idle preflight (no /compact sent, no re-prep).
    h.setPane(CODEX_DRAFT_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(1);

    // 8b. Draft appearing at paste time (idle preflight passed, composer now has typed text) is caught by
    // preserveInput: true even when transport.draft_delivery=deliver, and held as prepared_awaiting_window.
    h.setPane(CODEX_IDLE_PANE);
    h.setStyledPaneOverride(CODEX_DRAFT_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "prepared_awaiting_window" });
    expect(h.sentTexts).toHaveLength(1);
    expect(h.enforcer.getPreparationState(h.codexSession)?.prepared).toBe(true);
    h.setStyledPaneOverride(null);

    // 9. Composer clears and seat is idle -> bare `/compact` submitted ONCE.
    h.setPane(CODEX_IDLE_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(2);
    expect(h.sentTexts[1]).toBe("/compact");

    // 10. Before native rollout confirms compaction, recovery waits (and `/compact` is never sent again).
    h.advance(5_000);
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: false, reason: "awaiting_compact_signal" });
    expect(h.sentTexts).toHaveLength(2);

    // 11. Codex writes native `type: "compacted"` record -> recovery prompt delivered once, skips empty audit, marks done.
    h.appendRollout({ timestamp: new Date(h.getNow() + 1000).toISOString(), type: "compacted", payload: { message: "", replacement_history: [] } });
    h.advance(2_000);
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(3);
    expect(h.sentTexts[2]).toContain("OpenRig post-compaction recovery for this Codex seat.");
    expect(h.sentTexts[2]).toContain(prepState.mapPath);
    expect(h.sentTexts[2]).toContain("rig queue whoami --json");
    expect(h.sentTexts[2]).toContain("rig queue list --destination");
    expect(h.enforcer.hasPendingPostCompactStage(h.codexSession)).toBe(false);
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(1);
  });

  it("reports unconfirmed /compact without blind retry and allows late native confirmation once", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85, compactSignalWaitMs: 10_000, lateCompactSignalWatchMs: 120_000 });
    const sample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 88,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.codexSession)!;
    h.writeRecap(validRecapBody(prep.marker));
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts).toEqual([expect.any(String), "/compact"]);

    // Advance past compactSignalWaitMs with no native compacted record.
    h.advance(15_000);
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: false, reason: "no_compact_boundary" });

    // Unconfirmed compaction surfaced in state and queue notice; no second /compact submitted.
    expect(h.enforcer.getUnconfirmedCompaction(h.codexSession)).toMatchObject({
      attemptId: prep.attemptId,
      reason: "no_compact_boundary",
      transcript: "not_run",
    });
    await vi.waitFor(() => {
      const notice = h.queueRepo.getById(`qitem-compaction-unconfirmed-${prep.attemptId}`);
      expect(notice).not.toBeNull();
      expect(notice?.destinationSession).toBe(h.parentSession);
    });
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(1);

    // Late native compaction arrives -> reseeds recovery once without submitting /compact again.
    h.appendRollout({ timestamp: new Date(h.getNow() + 1000).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(2_000);
    expect(await h.enforcer.drainPendingPreparedCompact({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: false, reason: "no_pending_stage" });
    expect(h.enforcer.hasPendingPostCompactStage(h.codexSession)).toBe(true);
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(3);
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(1);
  });

  it("handles early native compaction before prep completes, reports it, and recovers with latest durable RECAP.md", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    // Pre-existing durable RECAP.md from an earlier checkpoint (does NOT carry the new attempt marker).
    const recapPath = h.writeRecap([
      "# Prior Recap",
      "",
      "## Queue ownership",
      "- `qitem-early-1` owned by `dev-codex@demo-rig`.",
      "",
      "## Next action",
      "- Finish step 2.",
    ].join("\n"));

    const sample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 89,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.codexSession)!;
    expect(h.sentTexts).toHaveLength(1);

    // Codex natively compacts BEFORE the seat writes the new recap!
    h.advance(3_000);
    h.appendRollout({ timestamp: new Date(h.getNow()).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(1_000);

    // Next poll sees post-compaction usage drop to 18% -> detects early native compaction, disarms /compact, and sends recovery!
    const res = await h.enforcer.maybeAutoCompact({ ...sample, usedPercentage: 18 });
    expect(res).toEqual({ triggered: true });
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(0);
    expect(h.sentTexts).toHaveLength(2);
    expect(h.sentTexts[1]).toContain("Codex compacted natively");
    expect(h.sentTexts[1]).toContain(recapPath);
    expect(h.sentTexts[1]).toContain("rig queue whoami --json");
    expect(h.enforcer.getEarlyNativeCompaction(h.codexSession)).toMatchObject({
      attemptId: prep.attemptId,
      recapPath,
      recapPresent: true,
    });
    expect(h.enforcer.getMissingRecap(h.codexSession)).toBeNull();
    await vi.waitFor(() => {
      const notice = h.queueRepo.getById(`qitem-compaction-early-native-${prep.attemptId}`);
      expect(notice).not.toBeNull();
      expect(notice?.summary).toContain("latest durable recap available");
    });
  });

  it("surfaces a missing durable RECAP.md via state, recovery prompt, and operator queue notice", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    const sample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 91,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.codexSession)!;

    // Early native compaction with NO RECAP.md on disk at all.
    h.advance(2_000);
    h.appendRollout({ timestamp: new Date(h.getNow()).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(1_000);

    expect(await h.enforcer.maybeAutoCompact({ ...sample, usedPercentage: 14 })).toEqual({ triggered: true });
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(0);
    expect(h.sentTexts[1]).toContain("MISSING RECAP GAP");
    expect(h.enforcer.getMissingRecap(h.codexSession)).toMatchObject({
      attemptId: prep.attemptId,
      recapPath: prep.mapPath,
    });
    await vi.waitFor(() => {
      expect(h.queueRepo.getById(`qitem-compaction-early-native-${prep.attemptId}`)).not.toBeNull();
      expect(h.queueRepo.getById(`qitem-compaction-missing-recap-${prep.attemptId}`)).not.toBeNull();
    });
  });

  it("recovers across daemon restart without re-sending prep or replaying /compact", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    const sample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 86,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.codexSession)!;
    h.writeRecap(validRecapBody(prep.marker));
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(2);
    expect(h.sentTexts[1]).toBe("/compact");

    // Simulate daemon restart while waiting for native compaction confirmation.
    const restarted = h.recreateEnforcer("daemon-2");
    restarted.recoverSeat({ sessionName: h.codexSession, cwd: h.workspaceDir, runtime: "codex" });
    expect(restarted.hasPendingPostCompactStage(h.codexSession)).toBe(true);

    // Before native compaction record appears, restart holds recovery and never replays /compact.
    h.advance(4_000);
    expect(await restarted.drainPendingPostCompactStage({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: false, reason: "awaiting_compact_signal" });
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(1);

    // Native compaction arrives after restart -> recovery delivered once!
    h.appendRollout({ timestamp: new Date(h.getNow() + 500).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(1_000);
    expect(await restarted.drainPendingPostCompactStage({
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    })).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(3);
    expect(h.sentTexts[2]).toContain("OpenRig post-compaction recovery for this Codex seat.");
    expect(restarted.hasPendingPostCompactStage(h.codexSession)).toBe(false);
  });

  it("wires /api/compaction routes cleanly for Codex via CompactionEnforcerRegistry", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("sessionTransport" as never, h.transport);
      c.set("contextUsageStore" as never, h.usageStore);
      c.set("db" as never, h.db);
      c.set("compactionEnforcer" as never, h.registry);
      await next();
    });
    app.route("/api/compaction", compactionRoutes());

    // Start automatic prep via registry, trigger early native compaction with missing recap, and verify /state + /rearm + /cancel.
    await h.registry.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 86,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });
    h.advance(2_000);
    h.appendRollout({ timestamp: new Date(h.getNow()).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(1_000);
    await h.registry.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 12,
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });

    const stateRes = await app.request(`/api/compaction/state?session=${encodeURIComponent(h.codexSession)}`);
    expect(stateRes.status).toBe(200);
    const stateBody = await stateRes.json() as Record<string, unknown>;
    expect(stateBody.nativeCompactedBeforePrep).toBeTruthy();
    expect(stateBody.missingRecap).toBeTruthy();

    const rearmRes = await app.request("/api/compaction/rearm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: h.codexSession }),
    });
    expect(rearmRes.status).toBe(200);
  });

  it("recognizes Codex 0.180.0 horizontal-rule framed composer with wrapped status footer as empty idle vs occupied draft", () => {
    const rule = "─".repeat(80);
    const idleFramed = [
      "• Ready.",
      rule,
      "› Ask Codex to do anything",
      rule,
      "  gpt-6.3-astra medium · /tmp/workspace/example-repo · 14% left ·",
      "  dev-codex@demo-rig",
      "  ? for shortcuts",
    ].join("\n");
    const draftFramed = [
      "• Ready.",
      rule,
      "› hold on, reviewing the patch before compacting",
      rule,
      "  gpt-6.3-astra medium · /tmp/workspace/example-repo · 14% left ·",
      "  dev-codex@demo-rig",
      "  ? for shortcuts",
    ].join("\n");
    const stagedCompactFramed = [
      "• Ready.",
      rule,
      "› /compact",
      rule,
      "  gpt-6.3-astra medium · /tmp/workspace/example-repo · 14% left ·",
      "  dev-codex@demo-rig",
      "  ? for shortcuts",
    ].join("\n");

    expect(classifyPaneActivity(idleFramed, { runtime: "codex" }).state).toBe("agent_idle");
    expect(readInputBox(idleFramed, "codex", "/compact")).toBe("empty");

    expect(classifyPaneActivity(draftFramed, { runtime: "codex" }).state).not.toBe("agent_idle");
    expect(readInputBox(draftFramed, "codex", "/compact")).toBe("other");

    expect(readInputBox(stagedCompactFramed, "codex", "/compact")).toBe("exact");
  });

  it("detects, reports, and recovers from native compaction during a busy turn that deferred preparation", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    h.writeRecap("# Prior durable recap\n\n- Continuing active assignment.\n");

    // Seat crosses 90% mid-turn: preparation is deferred without typing, while attempt is recorded as sending.
    h.setPane(CODEX_RUNNING_PANE);
    const highRes = await h.enforcer.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 90,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });
    expect(highRes).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(0);
    expect(h.enforcer.getPreparationState(h.codexSession)?.status).toBe("sending");

    // Codex natively compacts during that busy turn, dropping usage to 18%, then returns idle.
    h.advance(5_000);
    h.appendRollout({ timestamp: new Date(h.getNow()).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(1_000);
    h.setPane(CODEX_IDLE_PANE);

    const lowRes = await h.enforcer.maybeAutoCompact({
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex",
      usedPercentage: 18,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    });
    expect(lowRes).toEqual({ triggered: true });
    expect(h.enforcer.getEarlyNativeCompaction(h.codexSession)).toMatchObject({ recapPresent: true });
    expect(h.sentTexts).toHaveLength(1);
    expect(h.sentTexts[0]).toContain("OpenRig post-compaction recovery for this Codex seat.");
    expect(h.sentTexts[0]).not.toContain("/compact");

    // Wait for async onNativeCompactedBeforePrep queue notice.
    const attemptId = h.enforcer.getEarlyNativeCompaction(h.codexSession)!.attemptId;
    await vi.waitFor(() => {
      const notice = h.queueRepo.getById(`qitem-compaction-early-native-${attemptId}`);
      expect(notice).not.toBeNull();
      expect(notice?.summary).toContain("latest durable recap available");
    });
  });

  it("detects, reports, and recovers from native compaction after an uncancelled automatic preparation stops at its deadline", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    h.setPane(CODEX_IDLE_PANE);

    const highSample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 88,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };
    expect(await h.enforcer.maybeAutoCompact(highSample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(1);

    // Let the automatic 25-minute preparation deadline expire (status becomes stopped, not cancelled, compact not_sent).
    h.advance(26 * 60_000);
    h.enforcer.reconcilePreparations();
    expect(h.enforcer.getPreparationState(h.codexSession)?.status).toBe("stopped");

    // Codex natively compacts afterwards without a recap, dropping usage to 20%.
    h.advance(2_000);
    h.appendRollout({ timestamp: new Date(h.getNow()).toISOString(), type: "compacted", payload: { message: "" } });
    h.advance(1_000);

    const recoverRes = await h.enforcer.maybeAutoCompact({
      ...highSample,
      usedPercentage: 20,
      sampledAt: new Date(h.getNow()).toISOString(),
    });
    expect(recoverRes).toEqual({ triggered: true });
    expect(h.enforcer.getEarlyNativeCompaction(h.codexSession)).toMatchObject({ recapPresent: false });
    expect(h.enforcer.getMissingRecap(h.codexSession)).toBeTruthy();
    expect(h.sentTexts).toHaveLength(2);
    expect(h.sentTexts[1]).toContain("OpenRig post-compaction recovery for this Codex seat.");

    const stoppedAttemptId = h.enforcer.getEarlyNativeCompaction(h.codexSession)!.attemptId;
    await vi.waitFor(() => {
      const notice = h.queueRepo.getById(`qitem-compaction-early-native-${stoppedAttemptId}`);
      expect(notice).not.toBeNull();
      expect(notice?.summary).toContain("NO durable RECAP.md found");
    });
  });

  it("preserves a draft that appears between idle check and preparation paste instead of typing over it", async () => {
    const h = setup({ codexEnabled: true, codexThreshold: 85, deliverOverDraft: true });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());

    // Idle preflight passes, but a draft appears in the composer before paste.
    h.setPane(CODEX_IDLE_PANE);
    h.setStyledPaneOverride(CODEX_DRAFT_PANE);
    const sample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 87,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.rolloutPath,
      sessionId: h.conversationId,
    };
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    expect(h.sentTexts).toHaveLength(0);
    expect(h.enforcer.getPreparationState(h.codexSession)?.status).toBe("sending");

    // Once the draft clears, preparation delivers cleanly.
    h.setStyledPaneOverride(null);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(1);
    expect(h.sentTexts[0]).toContain("rig context recap-write --file");
  });
});
