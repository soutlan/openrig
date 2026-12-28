import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import {
  ANTIGRAVITY_DB_STATUS_DONE,
  ANTIGRAVITY_DB_STEP_CHECKPOINT,
  ANTIGRAVITY_DB_STEP_USER_INPUT,
  antigravityCompactEvidenceSince,
  createAntigravityCompactSignalSince,
  resolveAntigravityConversationDbPath,
  resolveAntigravityTranscriptPath,
} from "../src/domain/antigravity-compact-evidence.js";
import {
  ANTIGRAVITY_RESTORE_PROMPT_PREFIX,
  antigravityRestorePendingMarkerPath,
  buildAntigravityPostCompactRestorePrompt,
  clearAntigravityRestorePendingMarker,
  createAntigravityCompactionRuntimeSpec,
  inspectAntigravityRestoreMap,
} from "../src/domain/antigravity-compaction-spec.js";
import {
  ClaudeCompactionEnforcer,
  COMPACTION_RECORD_FILE,
  MANAGED_COMPACT_PREFIX,
} from "../src/domain/claude-compaction-enforcer.js";
import { codexCompactEvidenceSince } from "../src/domain/codex-compact-evidence.js";
import { createCodexCompactionRuntimeSpec } from "../src/domain/codex-compaction-spec.js";
import { CompactionEnforcerRegistry } from "../src/domain/compaction-enforcer-registry.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { materializeContinuityPolicy } from "../src/domain/continuity-policy-materializer.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { compactionRoutes } from "../src/routes/compaction.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const AGY_IDLE_PANE = [
  "Assistant: Ready.",
  "────────────────────────────────────────────────────────",
  "> \x1b[2mAsk anything...\x1b[0m",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 82% · shift+tab mode",
].join("\n");

const AGY_RUNNING_PANE = [
  "⠋ Thinking... (8s) · esc to cancel",
  "────────────────────────────────────────────────────────",
  "> \x1b[2mAsk anything...\x1b[0m",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 82% · shift+tab mode",
].join("\n");

const AGY_PERMISSION_PANE = [
  "Accept this file edit?",
  "1. Yes",
  "2. Always allow edits in this session",
  "3. No",
  "↑/↓ Navigate · tab Amend",
].join("\n");

const AGY_DRAFT_PANE = [
  "Assistant: Ready.",
  "────────────────────────────────────────────────────────",
  "> \x1b[0mwait before compacting this branch",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 82% · shift+tab mode",
].join("\n");

const CODEX_IDLE_PANE = [
  "• Ready.",
  "",
  "› \x1b[2mAsk Codex to do anything\x1b[0m",
  "",
  "  gpt-6.3-astra medium · /tmp/workspace",
  "  ? for shortcuts                                         15% context left",
].join("\n");

const AGY_UUID = "11111111-2222-3333-4444-555555555555";
const CODEX_UUID = "019da540-310c-7593-b013-623965f204e2";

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

function encodeStepMetadata(ms: number): Buffer {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  const ts = Buffer.concat([encodeVarintField(1, seconds), ...(nanos > 0 ? [encodeVarintField(2, nanos)] : [])]);
  return encodeLengthDelimited(1, ts);
}

function encodeUserInputPayload(text: string): Buffer {
  return encodeLengthDelimited(19, encodeLengthDelimited(2, Buffer.from(text, "utf8")));
}

interface AgyHarness {
  db: Database.Database;
  rigId: string;
  rigRepo: RigRepository;
  sessionRegistry: SessionRegistry;
  settingsStore: SettingsStore;
  usageStore: ContextUsageStore;
  transport: SessionTransport;
  enforcer: ClaudeCompactionEnforcer;
  codexEnforcer: ClaudeCompactionEnforcer;
  registry: CompactionEnforcerRegistry;
  sentTexts: string[];
  root: string;
  homeDir: string;
  userHomeDir: string;
  topologyRoot: string;
  workspaceDir: string;
  agyNodeId: string;
  codexNodeId: string;
  agySession: string;
  codexSession: string;
  transcriptPath: string;
  rolloutPath: string;
  setPane: (pane: string) => void;
  setStyledPaneOverride: (pane: string | null) => void;
  setNow: (ms: number) => void;
  advance: (ms: number) => void;
  getNow: () => number;
  appendTranscript: (record: unknown) => void;
  recordStopEvent: (subtype?: string, generation?: string) => void;
  writeStatuslineSidecar: (opts: { totalInputTokens: number; usedPercentage: number; contextWindowSize?: number }) => void;
  recreateEnforcer: (daemonInstance?: string) => ClaudeCompactionEnforcer;
}

function makeHarness(opts?: {
  agyEnabled?: boolean;
  agyThreshold?: number;
  agyCompactInstruction?: string;
  codexEnabled?: boolean;
  codexThreshold?: number;
  claudeEnabled?: boolean;
  claudeThreshold?: number;
  skipInitialTranscript?: boolean;
  compactSignalWaitMs?: number;
}): AgyHarness {
  const root = mkdtempSync(join(tmpdir(), "agy-compaction-014-"));
  const homeDir = join(root, "openrig-home");
  const userHomeDir = join(root, "user-home");
  const topologyRoot = join(root, "topology");
  const workspaceDir = join(root, "workspace");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(userHomeDir, { recursive: true });
  mkdirSync(join(topologyRoot, "rigs", "demo-rig"), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const db = createAllMigrationsTestDb();
  const rigRepo = new RigRepository(db);
  const sessionRegistry = new SessionRegistry(db);

  const rig = rigRepo.createRig("demo-rig");
  const agy = rigRepo.addNode(rig.id, "dev.agy", { role: "worker", runtime: "antigravity", cwd: workspaceDir });
  const agySess = sessionRegistry.registerSession(agy.id, "dev-agy@demo-rig");
  sessionRegistry.updateResumeToken(agySess.id, "antigravity_id", AGY_UUID, "hook");
  sessionRegistry.updateStatus(agySess.id, "running");
  sessionRegistry.updateBinding(agy.id, { tmuxSession: "dev-agy@demo-rig", tmuxPane: "%1" });
  db.prepare(
    "UPDATE occupant_tenures SET generation_uuid = 'gen-agy-1' WHERE node_id = ?",
  ).run(agy.id);

  const codex = rigRepo.addNode(rig.id, "dev.codex", { role: "worker", runtime: "codex", cwd: workspaceDir });
  const codexSess = sessionRegistry.registerSession(codex.id, "dev-codex@demo-rig");
  sessionRegistry.updateResumeToken(codexSess.id, "codex_thread_id", CODEX_UUID, "hook");
  sessionRegistry.updateStatus(codexSess.id, "running");
  sessionRegistry.updateBinding(codex.id, { tmuxSession: "dev-codex@demo-rig", tmuxPane: "%2" });
  db.prepare(
    "UPDATE occupant_tenures SET generation_uuid = 'gen-codex-1' WHERE node_id = ?",
  ).run(codex.id);

  const settingsStore = new SettingsStore(join(homeDir, "config.json"));
  settingsStore.set("topology.root", topologyRoot);
  if (opts?.agyEnabled !== undefined) settingsStore.set("policies.antigravity_compaction.enabled", String(opts.agyEnabled));
  if (opts?.agyThreshold !== undefined) settingsStore.set("policies.antigravity_compaction.threshold_percent", String(opts.agyThreshold));
  if (opts?.agyCompactInstruction !== undefined) settingsStore.set("policies.antigravity_compaction.compact_instruction", opts.agyCompactInstruction);
  if (opts?.codexEnabled !== undefined) settingsStore.set("policies.codex_compaction.enabled", String(opts.codexEnabled));
  if (opts?.codexThreshold !== undefined) settingsStore.set("policies.codex_compaction.threshold_percent", String(opts.codexThreshold));
  if (opts?.claudeEnabled !== undefined) settingsStore.set("policies.claude_compaction.enabled", String(opts.claudeEnabled));
  if (opts?.claudeThreshold !== undefined) settingsStore.set("policies.claude_compaction.threshold_percent", String(opts.claudeThreshold));

  const usageStore = new ContextUsageStore(db, { stateDir: homeDir });
  const sentTexts: string[] = [];
  let paneContent = AGY_IDLE_PANE;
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
          await sendOpts.beforePaste("%1");
        } catch (err) {
          const e = err as { code?: string; message?: string; inputReadFailure?: unknown };
          return {
            ok: false as const,
            code: e.code ?? "draft_input_busy",
            message: e.message ?? "held",
            inputIssued: false,
            ...(e.inputReadFailure ? { inputReadFailure: e.inputReadFailure } : {}),
          };
        }
      }
      sentTexts.push(text);
      return { ok: true as const };
    },
    sendKeys: async () => ({ ok: true as const }),
    capturePaneContent: async (target: string, _lines?: number, capOpts?: { escapeSequences?: boolean }) => {
      const isCodex = target.includes("codex") || target === "%2";
      const base = isCodex ? CODEX_IDLE_PANE : paneContent;
      const effective = capOpts?.escapeSequences ? (styledPaneOverride ?? base) : base;
      return capOpts?.escapeSequences ? effective : effective.replace(/\x1b\[[0-9;]*m/g, "");
    },
    getPaneCursorPosition: async (target: string) => {
      const isCodex = target.includes("codex") || target === "%2";
      const effective = isCodex ? CODEX_IDLE_PANE : (styledPaneOverride ?? paneContent);
      return {
        x: effective === AGY_DRAFT_PANE ? 36 : 2,
        y: 2,
        width: 120,
        height: 40,
      };
    },
    captureComposerSnapshot: async (target: string) => {
      const isCodex = target.includes("codex") || target === "%2";
      const effective = isCodex ? CODEX_IDLE_PANE : (styledPaneOverride ?? paneContent);
      return {
        screen: effective,
        cursor: {
          x: effective === AGY_DRAFT_PANE ? 36 : 2,
          y: 2,
          width: 120,
          height: 40,
        },
        inMode: false,
      };
    },
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async (target: string) => [
      { id: target.includes("codex") ? "%2" : "%1", active: true, width: 120, height: 40, command: target.includes("codex") ? "codex" : "agy", pid: 1000 },
    ],
    startPipePane: async () => ({ ok: true as const }),
    stopPipePane: async () => ({ ok: true as const }),
    getPanePid: async () => 1000,
    getPaneCommand: async (target: string) => (target.includes("codex") ? "codex" : "agy"),
  } as unknown as TmuxAdapter;

  const transport = new SessionTransport({
    db,
    rigRepo,
    sessionRegistry,
    tmuxAdapter,
    deliverOverDraft: () => true,
    now: () => new Date(nowMs),
    sleep,
    waitForIdlePollMs: 1,
    listProcesses: async () => [
      { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, command: "-zsh", executableName: "zsh", state: "S" },
      { pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, command: "agy --no-server", executableName: "agy", state: "S", startedAt: "2026-12-25T10:00:00Z" },
    ],
  });

  const transcriptPath = resolveAntigravityTranscriptPath(AGY_UUID, userHomeDir)!;
  if (!opts?.skipInitialTranscript) {
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(nowMs - 60_000).toISOString(), content: "initial" })}\n`,
      "utf8",
    );
  }

  const rolloutPath = join(root, `rollout-${CODEX_UUID}.jsonl`);
  writeFileSync(
    rolloutPath,
    `${JSON.stringify({ timestamp: new Date(nowMs - 60_000).toISOString(), type: "session_meta", payload: { id: CODEX_UUID, session_id: CODEX_UUID } })}\n`,
    "utf8",
  );

  const buildAgyEnforcer = (daemonInstance?: string) => new ClaudeCompactionEnforcer(settingsStore, transport, {
    spec: createAntigravityCompactionRuntimeSpec({ homeDir: userHomeDir, now: () => nowMs }),
    openrigHome: homeDir,
    daemonInstance,
    now: () => nowMs,
    sleep,
    compactSignalSince: createAntigravityCompactSignalSince({
      db,
      homeDir: userHomeDir,
      resolveSessionContext: () => ({ sessionId: AGY_UUID, transcriptPath }),
    }),
    compactTranscriptEvidence: (p, sinceMs, sid) => antigravityCompactEvidenceSince(p, sinceMs, { sessionId: sid, homeDir: userHomeDir }),
    compactSignalWaitMs: opts?.compactSignalWaitMs ?? 30_000,
    lateCompactSignalWatchMs: 300_000,
    compactSendIdleWaitMs: 50,
    postCompactSendWaitMs: 50,
    manualPrepWaitMs: 1_000,
    resolveOccupantGeneration: () => "gen-agy-1",
  });

  const agyEnforcer = buildAgyEnforcer("daemon-1");
  const codexEnforcer = new ClaudeCompactionEnforcer(settingsStore, transport, {
    spec: createCodexCompactionRuntimeSpec(),
    openrigHome: homeDir,
    daemonInstance: "daemon-1",
    now: () => nowMs,
    sleep,
    compactSignalSince: () => null,
    compactTranscriptEvidence: (p, sinceMs, sid) => codexCompactEvidenceSince(p, sinceMs, { sessionId: sid }),
    compactSignalWaitMs: 30_000,
    compactSendIdleWaitMs: 50,
    postCompactSendWaitMs: 50,
    resolveOccupantGeneration: () => "gen-codex-1",
  });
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
    ["antigravity", agyEnforcer],
  ]);

  return {
    db,
    rigId: rig.id,
    rigRepo,
    sessionRegistry,
    settingsStore,
    usageStore,
    transport,
    enforcer: agyEnforcer,
    codexEnforcer,
    registry,
    sentTexts,
    root,
    homeDir,
    userHomeDir,
    topologyRoot,
    workspaceDir,
    agyNodeId: agy.id,
    codexNodeId: codex.id,
    agySession: "dev-agy@demo-rig",
    codexSession: "dev-codex@demo-rig",
    transcriptPath,
    rolloutPath,
    setPane: (pane) => { paneContent = pane; },
    setStyledPaneOverride: (pane) => { styledPaneOverride = pane; },
    setNow: (ms) => { nowMs = ms; },
    advance: (ms) => { nowMs += ms; },
    getNow: () => nowMs,
    appendTranscript: (record) => {
      mkdirSync(dirname(transcriptPath), { recursive: true });
      appendFileSync(transcriptPath, `${JSON.stringify(record)}\n`, "utf8");
    },
    recordStopEvent: (subtype = "TERMINAL_CUSTOM_HOOK", generation = "gen-agy-1") => {
      const eventAt = new Date(nowMs).toISOString();
      const createdAt = eventAt.slice(0, 19).replace("T", " ");
      db.prepare(
        "INSERT INTO events (type, rig_id, node_id, payload, created_at) VALUES ('agent.activity', ?, ?, ?, ?)",
      ).run(
        rig.id,
        agy.id,
        JSON.stringify({
          activity: {
            rawEvent: "Stop",
            rawSubtype: subtype,
            state: "idle",
            generation,
            eventAt,
          },
        }),
        createdAt,
      );
    },
    writeStatuslineSidecar: ({ totalInputTokens, usedPercentage, contextWindowSize = 1_048_576 }) => {
      const dir = join(homeDir, "state", "context-usage");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "dev-agy@demo-rig.json"),
        JSON.stringify({
          source: "antigravity_statusline",
          session_name: "dev-agy@demo-rig",
          session_id: AGY_UUID,
          conversation_id: AGY_UUID,
          occupant_generation: "gen-agy-1",
          transcript_path: transcriptPath,
          sampled_at: new Date(nowMs).toISOString(),
          context_window: {
            total_input_tokens: totalInputTokens,
            total_output_tokens: 1_000,
            context_window_size: contextWindowSize,
            used_percentage: usedPercentage,
            remaining_percentage: Math.max(0, 100 - usedPercentage),
          },
        }),
        "utf8",
      );
    },
    recreateEnforcer: (daemonInstance = "daemon-2") => buildAgyEnforcer(daemonInstance),
  };
}

describe("Antigravity compaction enforcer, ContextMonitor, routes, continuity overrides & PR #3 polish (ticket 014)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function setup(opts?: Parameters<typeof makeHarness>[0]): AgyHarness {
    const h = makeHarness(opts);
    cleanups.push(() => {
      h.db.close();
      rmSync(h.root, { recursive: true, force: true });
    });
    return h;
  }

  it("reloads Antigravity input-token overrides from the observed sidecar model", async () => {
    const h = setup({ agyEnabled: true });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    h.writeStatuslineSidecar({ totalInputTokens: 420_000, usedPercentage: 82 });
    const path = h.usageStore.getSidecarPath(h.agySession);
    const sample = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...sample, model: { id: "model-a.1" } }));
    const key = "policies.antigravity_compaction.models.model-a.1.threshold_tokens";
    const monitor = new ContextMonitor(h.db, h.usageStore, undefined, h.registry);
    h.settingsStore.set(key, "420001");
    await monitor.pollOnce();
    expect(h.sentTexts).toHaveLength(0);
    h.settingsStore.set(key, "420000");
    await monitor.pollOnce();
    expect(h.sentTexts[0]).toContain("420000 tokens (limit 420000 tokens, model scope, file)");
  });

  it("triggers via ContextMonitor against compactionUsedPercentage (512k ceiling %, NOT full-window %), isolates policies, and writes zero rows to 205_compaction_readings", async () => {
    const h = setup({ claudeEnabled: true, claudeThreshold: 50, codexEnabled: true, codexThreshold: 50, agyEnabled: false, agyThreshold: 80 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());

    // 419,430 input tokens on 1,048,576 window -> full-window usedPercentage = 40%, ceiling compactionUsedPercentage = 81.92%.
    h.writeStatuslineSidecar({ totalInputTokens: 419_430, usedPercentage: 81.92 });
    const monitor = new ContextMonitor(h.db, h.usageStore, undefined, h.registry);

    // Policy off -> Claude/Codex enabled must NOT trigger Antigravity.
    await monitor.pollOnce();
    expect(h.sentTexts).toHaveLength(0);

    // Enable Antigravity at 80%. First sample below ceiling threshold (75% ceiling, 37% full window) -> no trigger.
    h.settingsStore.set("policies.antigravity_compaction.enabled", "true");
    h.writeStatuslineSidecar({ totalInputTokens: 384_000, usedPercentage: 75 });
    await monitor.pollOnce();
    expect(h.sentTexts).toHaveLength(0);

    // Cross ceiling threshold (81.92% ceiling >= 80%, while full-window usedPercentage is only 40%) -> triggers prep!
    h.writeStatuslineSidecar({ totalInputTokens: 419_430, usedPercentage: 81.92 });
    await monitor.pollOnce();
    expect(h.sentTexts).toHaveLength(1);
    expect(h.sentTexts[0]).toContain("OpenRig Antigravity automatic compaction preparation is now required.");
    expect(h.sentTexts[0]).toContain("81.92%");

    // Zero Antigravity rows in 205_compaction_readings (zero-migration rollback guarantee).
    const readingsCount = (h.db.prepare("SELECT COUNT(*) AS n FROM compaction_readings").get() as { n: number }).n;
    expect(readingsCount).toBe(0);
  });

  it("executes full ADR 0003 lifecycle: defer on busy/prompt/draft -> atomic map + marker -> bare /compact -> paired Stop+CHECKPOINT -> restore -> audit", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80, agyCompactInstruction: "preserve open migration decisions" });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 82,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    };

    // 1. Active turn / permission prompt / composer draft defer prep without typing.
    for (const pane of [AGY_RUNNING_PANE, AGY_PERMISSION_PANE, AGY_DRAFT_PANE]) {
      h.setPane(pane);
      expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "waiting_for_idle" });
    }
    expect(h.sentTexts).toHaveLength(0);

    // 2. Idle empty composer receives prep prompt with threaded compact_instruction.
    h.setPane(AGY_IDLE_PANE);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(1);
    expect(h.sentTexts[0]).toContain("preserve open migration decisions");
    const prep = h.enforcer.getPreparationState(h.agySession)!;
    expect(prep.status).toBe("waiting");

    // 3. Seat writes `<map>.tmp` with completion marker -> daemon publishes `<map>`, writes restore-pending marker, sends BARE `/compact`.
    mkdirSync(dirname(prep.mapPath), { recursive: true });
    writeFileSync(`${prep.mapPath}.tmp`, `# Antigravity Restore Map\n\n- Keep migration notes.\n${prep.marker}\n`, "utf8");

    // Stale `.expected.json` sentinel should be removed when daemon writes the Antigravity marker.
    const staleSentinel = join(h.homeDir, "compaction", "restore-pending", `${h.agySession}.expected.json`);
    mkdirSync(dirname(staleSentinel), { recursive: true });
    writeFileSync(staleSentinel, JSON.stringify({ version: 1, sessionName: h.agySession }), "utf8");

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(existsSync(prep.mapPath)).toBe(true);
    expect(existsSync(staleSentinel)).toBe(false);

    // Bare `/compact` ONLY — NEVER MANAGED_COMPACT_PREFIX or trailing args!
    expect(h.sentTexts).toHaveLength(2);
    expect(h.sentTexts[1]).toBe("/compact");
    expect(h.sentTexts[1]).not.toContain(MANAGED_COMPACT_PREFIX);

    // Daemon-written `$OPENRIG_HOME/compaction/restore-pending/<seat>.json` verified.
    const markerFile = antigravityRestorePendingMarkerPath(h.homeDir, h.agySession);
    expect(existsSync(markerFile)).toBe(true);
    const marker = JSON.parse(readFileSync(markerFile, "utf8"));
    expect(marker).toMatchObject({
      version: 1,
      runtime: "antigravity",
      managedRefocusPending: true,
      sessionName: h.agySession,
      sessionId: AGY_UUID,
      attemptId: prep.attemptId,
      restoreMapPath: prep.mapPath,
      deliveryCount: 0,
    });
    expect(marker.postCompactInstruction).toContain("preserve open migration decisions");

    // 4. Stop(TERMINAL_CUSTOM_HOOK) ALONE without CHECKPOINT(DONE) MUST NOT release recovery!
    h.advance(2_000);
    h.recordStopEvent("TERMINAL_CUSTOM_HOOK");
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    })).toEqual({ triggered: false, reason: "awaiting_compact_signal" });
    expect(h.sentTexts).toHaveLength(2);

    // 5. Append USER_INPUT("/compact") + CHECKPOINT(DONE) -> paired confirmation releases restore prompt!
    h.advance(1_000);
    h.appendTranscript({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: new Date(h.getNow()).toISOString(), content: "/compact" });
    h.advance(1_000);
    h.appendTranscript({ step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: new Date(h.getNow()).toISOString() });
    h.advance(500);

    // Active turn defers restore prompt until idle (send_failed without advancing stage).
    h.setPane(AGY_RUNNING_PANE);
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    })).toEqual({ triggered: false, reason: "send_failed" });
    expect(h.sentTexts).toHaveLength(2);
    expect(h.enforcer.getOwedRestore(h.agySession)?.stage).toBe("restore_prompt");

    // Idle composer receives restore prompt (`ANTIGRAVITY_RESTORE_PROMPT_PREFIX`, map path, threaded instruction).
    h.setPane(AGY_IDLE_PANE);
    expect(await h.enforcer.maybeAutoCompact({
      ...sample,
      usedPercentage: 22,
    })).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(3);
    expect(h.sentTexts[2]).toContain(ANTIGRAVITY_RESTORE_PROMPT_PREFIX);
    expect(h.sentTexts[2]).toContain(prep.mapPath);
    expect(h.sentTexts[2]).toContain("preserve open migration decisions");
    expect(h.enforcer.getOwedRestore(h.agySession)?.stage).toBe("compliance_prompt");

    // 6. Audit prompt follows when idle, finishing pending post-compact stages.
    h.advance(1_000);
    expect(await h.enforcer.maybeAutoCompact({
      ...sample,
      usedPercentage: 22,
    })).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(4);
    expect(h.sentTexts[3]).toContain("Now audit your Antigravity compaction restore");
    expect(h.enforcer.hasPendingPostCompactStage(h.agySession)).toBe(false);
    expect(h.enforcer.getOwedRestore(h.agySession)).toBeNull();
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(1);
  });

  it("confirms compaction via read-only conversations/<id>.db fallback when transcript_full.jsonl is absent", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80, skipInitialTranscript: true });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 85,
      sessionId: AGY_UUID,
    };

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.agySession)!;
    mkdirSync(dirname(prep.mapPath), { recursive: true });
    writeFileSync(`${prep.mapPath}.tmp`, `# Map\n${prep.marker}\n`, "utf8");
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts[1]).toBe("/compact");

    // Populate conversations/<uuid>.db with step_type=14 ("/compact") + step_type=23, status=3 (CHECKPOINT DONE), NO transcript_full.jsonl!
    const dbPath = resolveAntigravityConversationDbPath(AGY_UUID, { homeDir: h.userHomeDir })!;
    mkdirSync(dirname(dbPath), { recursive: true });
    const convDb = new BetterSqlite3(dbPath);
    try {
      convDb.exec(`
        CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      `);
      convDb.prepare("INSERT INTO trajectory_meta VALUES ('t1', ?)").run(AGY_UUID);
      convDb.prepare("INSERT INTO steps VALUES (0, ?, ?, ?, ?)").run(
        ANTIGRAVITY_DB_STEP_USER_INPUT, ANTIGRAVITY_DB_STATUS_DONE, encodeStepMetadata(h.getNow() - 10_000), encodeUserInputPayload("start"),
      );
      convDb.prepare("INSERT INTO steps VALUES (1, ?, ?, ?, ?)").run(
        ANTIGRAVITY_DB_STEP_USER_INPUT, ANTIGRAVITY_DB_STATUS_DONE, encodeStepMetadata(h.getNow() + 1_000), encodeUserInputPayload("/compact"),
      );
      convDb.prepare("INSERT INTO steps VALUES (2, ?, ?, ?, NULL)").run(
        ANTIGRAVITY_DB_STEP_CHECKPOINT, ANTIGRAVITY_DB_STATUS_DONE, encodeStepMetadata(h.getNow() + 2_000),
      );
    } finally {
      convDb.close();
    }

    h.advance(2_500);
    h.recordStopEvent("TERMINAL_CUSTOM_HOOK");
    expect(existsSync(h.transcriptPath)).toBe(false);
    expect(await h.enforcer.drainPendingPostCompactStage({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      sessionId: AGY_UUID,
    })).toEqual({ triggered: true });
    expect(h.sentTexts[2]).toContain(ANTIGRAVITY_RESTORE_PROMPT_PREFIX);
  });

  it("preserves COMPACTION-STATE.json across daemon restart and dispatches /api/compaction routes by row.runtime === 'antigravity'", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("sessionTransport" as never, h.transport);
      c.set("contextUsageStore" as never, h.usageStore);
      c.set("db" as never, h.db);
      c.set("compactionEnforcer" as never, h.registry);
      await next();
    });
    app.route("/api/compaction", compactionRoutes());

    // Manual trigger with skipMap=true -> returns 200 compact-sent with Antigravity wording!
    const triggerRes = await app.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: h.agySession, skipMap: true }),
    });
    expect(triggerRes.status).toBe(200);
    const triggerBody = await triggerRes.json() as { ok: boolean; stage: string; compact: string };
    expect(triggerBody).toMatchObject({ ok: true, stage: "compact-sent" });
    expect(triggerBody.compact).toContain("Antigravity");
    expect(h.sentTexts[h.sentTexts.length - 1]).toBe("/compact");

    // Verify COMPACTION-STATE.json exists on disk and /state exposes compact-sent + owedRestore Antigravity wait detail.
    const stateBefore = await (await app.request(`/api/compaction/state?session=${encodeURIComponent(h.agySession)}`)).json() as {
      state: { stage: string } | null;
      preparation: { status: string; mapPath: string };
      owedRestore: { stage: string; detail: string } | null;
    };
    expect(stateBefore.state?.stage).toBe("compact-sent");
    expect(stateBefore.preparation.status).toBe("compact-sent");
    expect(stateBefore.owedRestore?.stage).toBe("restore_prompt");
    expect(stateBefore.owedRestore?.detail).toContain("Antigravity");
    expect(existsSync(join(dirname(stateBefore.preparation.mapPath), COMPACTION_RECORD_FILE))).toBe(true);

    // Simulate daemon restart: recoverSeat picks up COMPACTION-STATE.json without replaying `/compact`.
    const restarted = h.recreateEnforcer("daemon-2");
    restarted.recoverSeat({ sessionName: h.agySession, cwd: h.workspaceDir, runtime: "antigravity" });
    expect(restarted.hasPendingPostCompactStage(h.agySession)).toBe(true);
    expect(restarted.getManualCompactionState(h.agySession)?.stage).toBe("compact-sent");
    expect(restarted.getOwedRestore(h.agySession)).toMatchObject({
      stage: "restore_prompt",
      detail: expect.stringContaining("Antigravity"),
    });

    // Confirm compaction after restart -> restore-sent then audit-sent without a second `/compact`!
    const compactCountBefore = h.sentTexts.filter((t) => t === "/compact").length;
    h.advance(1_000);
    h.appendTranscript({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: new Date(h.getNow()).toISOString(), content: "/compact" });
    h.advance(1_000);
    h.appendTranscript({ step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: new Date(h.getNow()).toISOString() });
    h.recordStopEvent("TERMINAL_CUSTOM_HOOK");
    h.advance(500);
    expect(await restarted.drainPendingPostCompactStage({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    })).toEqual({ triggered: true });
    expect(restarted.getManualCompactionState(h.agySession)?.stage).toBe("restore-sent");
    expect(h.sentTexts.filter((t) => t === "/compact")).toHaveLength(compactCountBefore);

    h.advance(500);
    expect(await restarted.drainPendingPostCompactStage({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    })).toEqual({ triggered: true });
    expect(restarted.getManualCompactionState(h.agySession)?.stage).toBe("audit-sent");
    expect(restarted.hasPendingPostCompactStage(h.agySession)).toBe(false);

    // Trigger with earlyAck=true on restarted daemon app (no skipMap) exposes `preparing` stage on /trigger and /state,
    // then cancel + rearm dispatch cleanly by runtime.
    const restartedRegistry = new CompactionEnforcerRegistry([["antigravity", restarted]]);
    const restartedApp = new Hono();
    restartedApp.use("*", async (c, next) => {
      c.set("sessionTransport" as never, h.transport);
      c.set("contextUsageStore" as never, h.usageStore);
      c.set("db" as never, h.db);
      c.set("compactionEnforcer" as never, restartedRegistry);
      await next();
    });
    restartedApp.route("/api/compaction", compactionRoutes());

    const prepTrigger = await restartedApp.request("/api/compaction/trigger", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: h.agySession, earlyAck: true }),
    });
    expect(prepTrigger.status).toBe(202);
    expect(await prepTrigger.json()).toMatchObject({ ok: true, stage: "preparing" });

    // Cancel + rearm dispatch to Antigravity enforcer via registry.
    const cancelRes = await restartedApp.request("/api/compaction/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: h.agySession }),
    });
    expect(cancelRes.status).toBe(200);
    const rearmRes = await restartedApp.request("/api/compaction/rearm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: h.agySession }),
    });
    expect(rearmRes.status).toBe(200);
  });

  it("enables per-seat compaction_strategy overrides for Antigravity in materializeContinuityPolicy and RigSpecInstantiator.seatContinuityPolicy", async () => {
    // 1. ContinuityPolicyMaterializer arms Antigravity seats when managed-compaction or apprentice-handover is selected.
    const managed = materializeContinuityPolicy({
      compactionStrategy: "managed-compaction",
      runtime: "antigravity",
      targetSession: "dev-agy@demo-rig",
      watchedFilePath: "/tmp/transcript_full.jsonl",
    });
    expect(managed.jobs).toHaveLength(1);
    expect(managed.jobs[0]!.policy).toBe("context-usage-threshold");

    const apprentice = materializeContinuityPolicy({
      compactionStrategy: "apprentice-handover",
      runtime: "antigravity",
      targetSession: "dev-agy@demo-rig",
      watchedFilePath: "/tmp/transcript_full.jsonl",
      mechanic: "mech@demo-rig",
    });
    expect(apprentice.jobs).toHaveLength(2);

    // 2. PodRigInstantiator.seatContinuityPolicy honors per-seat compaction_strategy for runtime: antigravity.
    const db = createAllMigrationsTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const podRepo = new PodRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const rigRoot = "/virtual-rig";
      const agentPath = `${rigRoot}/agents/agy-worker/agent.yaml`;
      const files: Record<string, string> = {
        [agentPath]: [
          'version: "0.2"',
          "name: agy-worker",
          "defaults:",
          "  runtime: antigravity",
          "  lifecycle:",
          "    compaction_strategy: managed-compaction",
          "resources:",
          "  skills: []",
          "profiles:",
          "  default:",
          "    uses:",
          "      skills: []",
        ].join("\n"),
      };
      const tmux = {
        createSession: vi.fn(async () => ({ ok: true as const })),
        killSession: vi.fn(async () => ({ ok: true as const })),
        sendText: vi.fn(async () => ({ ok: true as const })),
        hasSession: vi.fn(async () => true),
        listSessions: vi.fn(async () => []),
        listWindows: vi.fn(async () => []),
        listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }]),
        getPanePid: vi.fn(async () => 4242),
        getPaneCommand: vi.fn(async () => "agy"),
        sendKeys: vi.fn(async () => ({ ok: true as const })),
      } as unknown as TmuxAdapter;
      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      const startupOrchestrator = new StartupOrchestrator({
        db,
        sessionRegistry,
        eventBus,
        tmuxAdapter: tmux,
        sleep: async () => {},
        listProcesses: async () => [
          { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4243, executableName: "zsh", command: "-zsh", argv: ["-zsh"], startedAt: "Sat Jan  1 12:00:00 2000" },
          { pid: 4243, ppid: 4242, pgid: 4243, tpgid: 4243, executableName: "agy", command: "agy --no-server", argv: ["agy", "--no-server"], startedAt: "Sat Jan  1 12:00:00 2000" },
        ],
      });
      const agyAdapter = {
        runtime: "antigravity",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true })),
      };
      const inst = new PodRigInstantiator({
        db,
        rigRepo,
        podRepo,
        sessionRegistry,
        eventBus,
        nodeLauncher,
        startupOrchestrator,
        tmuxAdapter: tmux,
        fsOps: {
          exists: (p) => p in files,
          readFile: (p) => {
            if (!(p in files)) throw new Error(`ENOENT: ${p}`);
            return files[p]!;
          },
        },
        adapters: { antigravity: agyAdapter as never },
      });
      const yaml = [
        'version: "0.2"',
        "name: agy-spec-rig",
        "pods:",
        "  - id: dev",
        "    label: Dev",
        "    members:",
        "      - id: impl",
        "        agent_ref: local:agents/agy-worker",
        "        profile: default",
        "        runtime: antigravity",
        "        cwd: .",
        "    edges: []",
        "edges: []",
      ].join("\n");
      const res = await inst.instantiate(yaml, rigRoot);
      expect(res.ok, JSON.stringify(res)).toBe(true);
      if (!res.ok) return;
      const nodeId = rigRepo.getRig(res.result.rigId)!.nodes[0]!.id;
      expect(await inst.seatContinuityPolicy(res.result.rigId, nodeId)).toMatchObject({
        ok: true,
        compactionStrategy: "managed-compaction",
        runtime: "antigravity",
      });
    } finally {
      db.close();
    }
  });

  // PR #3 (010) carry-in polish regression test 1:
  // Defer without burning retries on draft_input_busy, draft_input_unknown, and draft_input_changed
  // across >= 3 consecutive held polls during preparation delivery.
  it.each(["draft_input_busy", "draft_input_unknown", "draft_input_changed"] as const)(
    "PR #3 polish: preparation hold on %s defers across 5 consecutive polls without burning retries, then delivers once cleared",
    async (holdReason) => {
      const h = setup({ agyEnabled: true, agyThreshold: 80, codexEnabled: true, codexThreshold: 85 });
      vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
      const realSend = h.transport.send.bind(h.transport);
      let remainingHolds = 5;
      vi.spyOn(h.transport, "send").mockImplementation(async (sessionName, text, sendOpts) => {
        if (remainingHolds > 0) {
          remainingHolds--;
          return {
            ok: false,
            sessionName,
            sent: false,
            inputPhase: "not_reached",
            reason: holdReason,
            error: `held (${holdReason})`,
          };
        }
        return realSend(sessionName, text, sendOpts);
      });

      const sample = {
        nodeId: h.agyNodeId,
        sessionName: h.agySession,
        cwd: h.workspaceDir,
        runtime: "antigravity" as const,
        usedPercentage: 84,
        sampledAt: new Date(h.getNow()).toISOString(),
        transcriptPath: h.transcriptPath,
        sessionId: AGY_UUID,
      };

      // 5 consecutive held polls (>= 3, exceeding MAX_PREPARATION_SEND_RETRIES=3!):
      // attempt MUST stay `status: "sending"` and NEVER fail or stop!
      for (let i = 0; i < 5; i++) {
        const res = await h.enforcer.maybeAutoCompact(sample);
        expect(res).toEqual({ triggered: false, reason: "waiting_for_idle" });
        const prep = h.enforcer.getPreparationState(h.agySession);
        expect(prep?.status).toBe("sending");
        expect(prep?.delivery).toBe("not_sent");
        expect(h.sentTexts).toHaveLength(0);
      }

      // 6th poll: hold clears -> preparation delivers cleanly!
      expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
      expect(h.enforcer.getPreparationState(h.agySession)?.status).toBe("waiting");
      expect(h.sentTexts).toHaveLength(1);
    },
  );

  // PR #3 (010) carry-in polish regression test 2:
  // Skip stoppedUncompactedAuto early-compaction detection when the policy is disabled.
  it("PR #3 polish: skips stoppedUncompactedAuto early-compaction detection when policy is disabled (Antigravity and Codex)", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80, codexEnabled: true, codexThreshold: 85 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());

    // 1. Antigravity: start auto prep -> let 25-minute deadline expire to status='stopped' (compact='not_sent').
    const agySample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    };
    expect(await h.enforcer.maybeAutoCompact(agySample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(1);

    // 2. Codex: start auto prep in parallel -> let both expire.
    const codexSample = {
      nodeId: h.codexNodeId,
      sessionName: h.codexSession,
      cwd: h.workspaceDir,
      runtime: "codex" as const,
      usedPercentage: 88,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.rolloutPath,
      sessionId: CODEX_UUID,
    };
    expect(await h.codexEnforcer.maybeAutoCompact(codexSample)).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(2);

    h.advance(26 * 60_000);
    h.enforcer.reconcilePreparations();
    h.codexEnforcer.reconcilePreparations();
    expect(h.enforcer.getPreparationState(h.agySession)?.status).toBe("stopped");
    expect(h.codexEnforcer.getPreparationState(h.codexSession)?.status).toBe("stopped");

    // Disable BOTH policies, then append native compaction records.
    h.settingsStore.set("policies.antigravity_compaction.enabled", "false");
    h.settingsStore.set("policies.codex_compaction.enabled", "false");
    h.advance(2_000);
    h.appendTranscript({ step_index: 5, type: "CHECKPOINT", status: "DONE", created_at: new Date(h.getNow()).toISOString() });
    appendFileSync(h.rolloutPath, `${JSON.stringify({ timestamp: new Date(h.getNow()).toISOString(), type: "compacted", payload: { message: "" } })}\n`, "utf8");
    h.advance(1_000);

    // Both MUST skip early-compaction recovery while policy is disabled (at both post-compaction low usage and high usage)!
    expect(await h.enforcer.maybeAutoCompact({ ...agySample, usedPercentage: 15 })).toEqual({ triggered: false, reason: "below_threshold" });
    expect(await h.codexEnforcer.maybeAutoCompact({ ...codexSample, usedPercentage: 15 })).toEqual({ triggered: false, reason: "below_threshold" });
    expect(await h.enforcer.maybeAutoCompact({ ...agySample, usedPercentage: 90 })).toEqual({ triggered: false, reason: "disabled" });
    expect(await h.codexEnforcer.maybeAutoCompact({ ...codexSample, usedPercentage: 90 })).toEqual({ triggered: false, reason: "disabled" });
    expect(h.enforcer.getEarlyNativeCompaction(h.agySession)).toBeNull();
    expect(h.codexEnforcer.getEarlyNativeCompaction(h.codexSession)).toBeNull();
    expect(h.sentTexts).toHaveLength(2);
  });

  // PR #5 P1-1 end-to-end regression: wrapped <USER_REQUEST>\n/compact\n</USER_REQUEST> in transcript_full.jsonl
  // confirms without any SQLite DB and delivers restore + audit.
  it("P1-1: confirms compaction and delivers restore/audit when transcript_full.jsonl wraps /compact in <USER_REQUEST>", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80, agyCompactInstruction: "preserve open review findings" });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    };

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.agySession)!;
    writeFileSync(`${prep.mapPath}.tmp`, `# Restore map\n${prep.marker}\n`, "utf8");

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    expect(h.sentTexts[1]).toBe("/compact");

    // Append real agy-format wrapped USER_INPUT + CHECKPOINT(DONE) with NO conversation DB on disk.
    h.advance(2_000);
    h.appendTranscript({
      step_index: 1,
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(h.getNow()).toISOString(),
      content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-25.\n</ADDITIONAL_METADATA>",
    });
    h.advance(1_000);
    h.appendTranscript({
      step_index: 2,
      type: "CHECKPOINT",
      status: "DONE",
      created_at: new Date(h.getNow()).toISOString(),
    });
    h.recordStopEvent("TERMINAL_CUSTOM_HOOK", "gen-agy-1");

    // Restore prompt + compliance audit deliver cleanly.
    const restoreRes = await h.enforcer.maybeAutoCompact({ ...sample, usedPercentage: 22 });
    expect(restoreRes).toEqual({ triggered: true });
    expect(h.sentTexts[2]).toContain(ANTIGRAVITY_RESTORE_PROMPT_PREFIX);
    expect(h.sentTexts[2]).toContain("preserve open review findings");

    h.advance(1_000);
    const auditRes = await h.enforcer.maybeAutoCompact({ ...sample, usedPercentage: 22 });
    expect(auditRes).toEqual({ triggered: true });
    expect(h.sentTexts[3]).toContain("audit your Antigravity compaction restore");
  });

  // PR #5 P2-1 regression: onBeforeCompactWrite failure (e.g. symlinked restore-pending dir) must
  // classify as not_sent (never uncertain), send no /compact, and never trigger restore/audit.
  it("P2-1: treats failed restore-pending marker write as not_sent and never sends /compact or restore/audit", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    };

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.agySession)!;
    writeFileSync(`${prep.mapPath}.tmp`, `# Restore map\n${prep.marker}\n`, "utf8");

    // Replace $OPENRIG_HOME/compaction/restore-pending with a symlink so writeAntigravityRestorePendingMarker throws.
    const outsideDir = join(h.root, "outside-target");
    mkdirSync(outsideDir, { recursive: true });
    const compactionDir = join(h.homeDir, "compaction");
    mkdirSync(compactionDir, { recursive: true });
    symlinkSync(outsideDir, join(compactionDir, "restore-pending"));

    const compactRes = await h.enforcer.maybeAutoCompact(sample);
    expect(compactRes).toEqual({ triggered: false, reason: "send_failed" });
    expect(h.sentTexts).toHaveLength(1); // only prep prompt; NO /compact!
    expect(h.enforcer.hasPendingPostCompactStage(h.agySession)).toBe(false);
    expect(h.enforcer.getPreparationState(h.agySession)?.reason).toBe("compact_prewrite_failed");
    expect(h.enforcer.getPreparationState(h.agySession)?.compact).toBe("not_sent");
    expect(h.enforcer.getPreparationState(h.agySession)?.status).toBe("stopped");

    // Subsequent polls must NOT send restore or audit prompts!
    h.advance(10_000);
    await h.enforcer.maybeAutoCompact({ ...sample, usedPercentage: 20 });
    expect(h.sentTexts).toHaveLength(1);
  });

  // PR #5 P2-3 regression: early native compaction with a finished-but-unpublished <map>.tmp
  // publishes the map, carries map path + compact_instruction into recovery, and omits the nonexistent marker check.
  it("P2-3: early native compaction publishes finished .tmp map, keeps compact_instruction, and omits nonexistent marker instruction", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80, agyCompactInstruction: "carry forward open migration blockers" });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    };

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.agySession)!;
    // Seat finished writing <mapPath>.tmp with marker, then AGY natively auto-compacted BEFORE OpenRig polled!
    writeFileSync(`${prep.mapPath}.tmp`, `# Completed draft map\n${prep.marker}\n`, "utf8");
    h.advance(2_000);
    h.appendTranscript({
      step_index: 5,
      type: "CHECKPOINT",
      status: "DONE",
      created_at: new Date(h.getNow()).toISOString(),
    });

    // Poll at dropped usage: early native compaction triggers recovery without ever sending /compact.
    expect(await h.enforcer.maybeAutoCompact({ ...sample, usedPercentage: 18 })).toEqual({ triggered: true });
    expect(h.sentTexts).toHaveLength(2); // prep + recovery (no /compact!)
    expect(existsSync(prep.mapPath)).toBe(true);
    expect(h.sentTexts[1]).toContain(ANTIGRAVITY_RESTORE_PROMPT_PREFIX);
    expect(h.sentTexts[1]).toContain(prep.mapPath);
    expect(h.sentTexts[1]).toContain("carry forward open migration blockers");
    expect(h.sentTexts[1]).toContain("compacted natively");
    expect(h.sentTexts[1]).not.toContain("First, check the daemon-written pending restore marker");
  });

  // PR #5 P2-4 regression: daemon-written markers are cleaned up on cancelPreparation and no_compact_boundary,
  // and attempt-scoped cleanup never deletes a newer attempt's marker.
  it("P2-4: removes pending restore markers on cancelPreparation and no_compact_boundary without touching newer attempts", async () => {
    // (a) Cancel path after /compact was sent (awaiting signal).
    const hCancel = setup({ agyEnabled: true, agyThreshold: 80, compactSignalWaitMs: 5_000 });
    vi.spyOn(Date, "now").mockImplementation(() => hCancel.getNow());
    const sampleA = {
      nodeId: hCancel.agyNodeId,
      sessionName: hCancel.agySession,
      cwd: hCancel.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(hCancel.getNow()).toISOString(),
      transcriptPath: hCancel.transcriptPath,
      sessionId: AGY_UUID,
    };
    expect(await hCancel.enforcer.maybeAutoCompact(sampleA)).toEqual({ triggered: true });
    const prepA = hCancel.enforcer.getPreparationState(hCancel.agySession)!;
    writeFileSync(`${prepA.mapPath}.tmp`, `# Map A\n${prepA.marker}\n`, "utf8");
    expect(await hCancel.enforcer.maybeAutoCompact(sampleA)).toEqual({ triggered: true });

    const markerPathA = antigravityRestorePendingMarkerPath(hCancel.homeDir, hCancel.agySession);
    expect(existsSync(markerPathA)).toBe(true);
    // Attempt-scoped cleanup with a mismatched attemptId must leave the current marker intact.
    expect(clearAntigravityRestorePendingMarker({
      sessionName: hCancel.agySession,
      attemptId: "some-older-attempt",
      openrigHome: hCancel.homeDir,
    })).toBe(false);
    expect(existsSync(markerPathA)).toBe(true);

    // Cancelling the active attempt removes its marker.
    hCancel.enforcer.cancelPreparation(hCancel.agySession);
    expect(existsSync(markerPathA)).toBe(false);

    // (b) no_compact_boundary path removes its unconfirmed attempt's marker.
    const hUnconfirmed = setup({ agyEnabled: true, agyThreshold: 80, compactSignalWaitMs: 5_000 });
    vi.spyOn(Date, "now").mockImplementation(() => hUnconfirmed.getNow());
    const sampleB = {
      nodeId: hUnconfirmed.agyNodeId,
      sessionName: hUnconfirmed.agySession,
      cwd: hUnconfirmed.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(hUnconfirmed.getNow()).toISOString(),
      transcriptPath: hUnconfirmed.transcriptPath,
      sessionId: AGY_UUID,
    };
    expect(await hUnconfirmed.enforcer.maybeAutoCompact(sampleB)).toEqual({ triggered: true });
    const prepB = hUnconfirmed.enforcer.getPreparationState(hUnconfirmed.agySession)!;
    writeFileSync(`${prepB.mapPath}.tmp`, `# Map B\n${prepB.marker}\n`, "utf8");
    expect(await hUnconfirmed.enforcer.maybeAutoCompact(sampleB)).toEqual({ triggered: true });

    const markerPathB = antigravityRestorePendingMarkerPath(hUnconfirmed.homeDir, hUnconfirmed.agySession);
    expect(existsSync(markerPathB)).toBe(true);

    // Advance past compactSignalWaitMs with no CHECKPOINT -> ends as no_compact_boundary and removes marker.
    hUnconfirmed.advance(10_000);
    const resB = await hUnconfirmed.enforcer.maybeAutoCompact(sampleB);
    expect(resB).toEqual({ triggered: false, reason: "no_compact_boundary" });
    expect(existsSync(markerPathB)).toBe(false);
  });

  // PR #5 P3-2, P3-3, P3-4 polish regressions.
  it("P3-2: skips inspectDurableRecap when restoreCarry.skipMap is set so --skip-map never fires missingRecap", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const onMissingRecap = vi.fn();
    const spec = createAntigravityCompactionRuntimeSpec({ homeDir: h.userHomeDir, now: () => h.getNow() });
    const inspectSpy = vi.spyOn(spec, "inspectDurableRecap");
    const enforcer = new ClaudeCompactionEnforcer(h.settingsStore, h.transport, {
      spec,
      openrigHome: h.homeDir,
      daemonInstance: "daemon-p3-2",
      now: () => h.getNow(),
      sleep: async (ms) => { h.advance(ms); },
      compactSignalSince: createAntigravityCompactSignalSince({
        db: h.db,
        homeDir: h.userHomeDir,
        resolveSessionContext: () => ({ sessionId: AGY_UUID, transcriptPath: h.transcriptPath }),
      }),
      compactTranscriptEvidence: (p, sinceMs, sid) => antigravityCompactEvidenceSince(p, sinceMs, { sessionId: sid, homeDir: h.userHomeDir }),
      compactSignalWaitMs: 30_000,
      compactSendIdleWaitMs: 50,
      postCompactSendWaitMs: 50,
      resolveOccupantGeneration: () => "gen-agy-1",
      onMissingRecap,
    });

    const trigger = await enforcer.triggerManualCompact({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      sessionId: AGY_UUID,
      transcriptPath: h.transcriptPath,
    }, { operatorInitiated: true, skipMap: true });
    expect(trigger).toMatchObject({ triggered: true, stage: "compact-sent" });
    expect(h.sentTexts.at(-1)).toBe("/compact");

    h.advance(1_000);
    h.appendTranscript({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: new Date(h.getNow()).toISOString(), content: "/compact" });
    h.advance(1_000);
    h.appendTranscript({ step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: new Date(h.getNow()).toISOString() });
    h.recordStopEvent("TERMINAL_CUSTOM_HOOK");
    h.advance(500);

    expect(await enforcer.drainPendingPostCompactStage({
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity",
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    })).toEqual({ triggered: true });
    expect(inspectSpy).not.toHaveBeenCalled();
    expect(onMissingRecap).not.toHaveBeenCalled();
    expect(h.sentTexts.at(-1)).toContain("--skip-map");
  });

  it("P3-3: inspectAntigravityRestoreMap prefers completed <mapPath>.tmp over an existing unmarked/partial mapPath", () => {
    const h = setup();
    const mapPath = join(h.root, "restore-map.md");
    const marker = "OPENRIG_COMPACT_DONE attempt=abc";
    writeFileSync(mapPath, "# Partial or previous attempt map without completion marker\n", "utf8");
    writeFileSync(`${mapPath}.tmp`, `# Completed current attempt map\n${marker}\n`, "utf8");

    const inspected = inspectAntigravityRestoreMap({ mapPath, marker });
    expect(inspected).toEqual({ path: mapPath, exists: true, matchesAttempt: true });
    expect(readFileSync(mapPath, "utf8")).toContain("# Completed current attempt map");
    expect(existsSync(`${mapPath}.tmp`)).toBe(false);
  });

  it("P3-4: rewrites the restore marker cleanly when late confirmation re-seeds after no_compact_boundary, and omits stale marker line if absent", async () => {
    const h = setup({ agyEnabled: true, agyThreshold: 80, compactSignalWaitMs: 5_000 });
    vi.spyOn(Date, "now").mockImplementation(() => h.getNow());
    const sample = {
      nodeId: h.agyNodeId,
      sessionName: h.agySession,
      cwd: h.workspaceDir,
      runtime: "antigravity" as const,
      usedPercentage: 84,
      sampledAt: new Date(h.getNow()).toISOString(),
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    };

    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });
    const prep = h.enforcer.getPreparationState(h.agySession)!;
    writeFileSync(`${prep.mapPath}.tmp`, `# Late-confirmed map\n${prep.marker}\n`, "utf8");
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: true });

    const markerPath = antigravityRestorePendingMarkerPath(h.homeDir, h.agySession);
    expect(existsSync(markerPath)).toBe(true);

    // Timeout -> failCompactWithoutBoundary removes the marker and starts the late-signal watch.
    h.advance(10_000);
    expect(await h.enforcer.maybeAutoCompact(sample)).toEqual({ triggered: false, reason: "no_compact_boundary" });
    expect(existsSync(markerPath)).toBe(false);

    // Late CHECKPOINT arrives within lateCompactSignalWatchMs -> re-seed rewrites the marker cleanly!
    h.advance(2_000);
    h.appendTranscript({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: new Date(h.getNow()).toISOString(), content: "/compact" });
    h.advance(1_000);
    h.appendTranscript({ step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: new Date(h.getNow()).toISOString() });
    h.advance(500);

    expect(await h.enforcer.maybeAutoCompact({
      ...sample,
      usedPercentage: 22,
    })).toEqual({ triggered: true });
    expect(existsSync(markerPath)).toBe(true);
    const rewritten = JSON.parse(readFileSync(markerPath, "utf8"));
    expect(rewritten).toMatchObject({
      runtime: "antigravity",
      managedRefocusPending: true,
      attemptId: prep.attemptId,
      restoreMapPath: prep.mapPath,
    });
    expect(h.sentTexts[2]).toContain(`First, check the daemon-written pending restore marker at ${markerPath}.`);

    // Direct helper check: when marker file is absent, the stale marker line is omitted.
    rmSync(markerPath, { force: true });
    const promptWithoutMarker = buildAntigravityPostCompactRestorePrompt({
      sessionName: h.agySession,
      openrigHome: h.homeDir,
      attemptMapPath: prep.mapPath,
      transcriptPath: h.transcriptPath,
      sessionId: AGY_UUID,
    });
    expect(promptWithoutMarker).not.toContain("First, check the daemon-written pending restore marker");
  });
});
