import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import {
  AntigravityInPlaceRestart,
  type AntigravityRestartTarget,
  type InPlaceAntigravityLauncher,
} from "../src/adapters/antigravity-restart-in-place.js";
import { ANTIGRAVITY_STATUSLINE_SOURCE } from "../src/adapters/antigravity-launch.js";
import { attachAntigravityObservedFields } from "../src/domain/antigravity-telemetry.js";
import {
  antigravityPermissionsFilePath,
  readAntigravitySeatPermissions,
} from "../src/domain/antigravity-permissions.js";
import { declaredCapabilities } from "../src/domain/connection-contract.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { getNodeInventoryWithContext } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { planRuntimeSwitchMaterials } from "../src/domain/runtime-switch-materials.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatRuntimeSwitchService } from "../src/domain/seat-runtime-switch-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const CONV_ID = "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70";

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

function encodeLengthDelimited(field: number, payload: Uint8Array): Uint8Array {
  const header = encodeVarint(field * 8 + 2);
  const len = encodeVarint(payload.byteLength);
  const out = new Uint8Array(header.length + len.length + payload.byteLength);
  out.set(header, 0);
  out.set(len, header.length);
  out.set(payload, header.length + len.length);
  return out;
}

function createFakeConversationDb(homeDir: string, conversationId: string, cwd: string): string {
  const convDir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(convDir, { recursive: true });
  const dbPath = path.join(convDir, `${conversationId}.db`);
  const convDb = new Database(dbPath);
  convDb.exec("CREATE TABLE trajectory_metadata_blob (data BLOB);");
  const uriBytes = new TextEncoder().encode(`file://${fs.realpathSync(cwd)}`);
  const idBytes = new TextEncoder().encode(conversationId);
  const nestedWorkspace = encodeLengthDelimited(1, encodeLengthDelimited(1, uriBytes));
  const idField = encodeLengthDelimited(6, idBytes);
  const blob = new Uint8Array(nestedWorkspace.length + idField.length);
  blob.set(nestedWorkspace, 0);
  blob.set(idField, nestedWorkspace.length);
  convDb.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(blob);
  convDb.close();
  return dbPath;
}

const IDLE_AGY_PANE = [
  "Assistant: Ready for next task.",
  "────────────────────────────────────────────────────────",
  "> Ask anything...",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 8% · shift+tab mode",
].join("\n");

const DRAFT_AGY_PANE = [
  "Assistant: Ready for next task.",
  "────────────────────────────────────────────────────────",
  "> half typed message",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 8% · shift+tab mode",
].join("\n");

const PROMPT_AGY_PANE = [
  "Accept this file edit?",
  "1. Yes",
  "2. No",
  "↑/↓ Navigate · tab Amend",
].join("\n");

describe("Antigravity full seat lifecycle: in-place restart, effort, readiness, handover, set-runtime, restore", () => {
  let db: Database.Database;
  let eventBus: EventBus;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let discoveryRepo: DiscoveryRepository;
  let tmpDir: string;
  let fakeHome: string;
  let workDir: string;
  let openrigHome: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    eventBus = new EventBus(db);
    rigRepo = new RigRepository(db);
    registry = new SessionRegistry(db);
    discoveryRepo = new DiscoveryRepository(db);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-lifecycle-test-"));
    fakeHome = path.join(tmpDir, "home");
    workDir = path.join(tmpDir, "workspace");
    openrigHome = path.join(tmpDir, "openrig-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(openrigHome, { recursive: true });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function setupSeat(runtime = "antigravity", sessionName = "lead@demo") {
    const rig = rigRepo.createRig("demo");
    const node = rigRepo.addNode(rig.id, "core.lead", {
      runtime,
      cwd: workDir,
      model: runtime === "antigravity" ? "gemini-4-neon" : "claude-sonnet-4-6",
    });
    const session = registry.registerClaimedSession(node.id, sessionName, "launch", "gen-1");
    registry.updateBinding(node.id, { tmuxSession: sessionName, tmuxWindow: "0", tmuxPane: "%1" });
    if (runtime === "antigravity") {
      registry.updateResumeToken(session.id, "antigravity_id", CONV_ID, "hook");
    }
    return { rig, node, session };
  }

  describe("AntigravityInPlaceRestart plan / apply / refusals / fail-closed", () => {
    it("plans, refuses plan_required/plan_changed/not_idle/resume_target_unverified, restarts shell_backed, and verifies", async () => {
      const { rig, node, session } = setupSeat("antigravity");
      createFakeConversationDb(fakeHome, CONV_ID, workDir);

      let nowMs = Date.parse("2026-12-25T12:00:00.000Z");
      const oldStartedAt = new Date(nowMs - 60_000).toISOString();
      let newStartedAt = new Date(nowMs + 2_000).toISOString();
      let paneText = IDLE_AGY_PANE;
      let phase: "old" | "shell" | "new" = "old";
      let sidecarPending = false;

      const listProcesses = vi.fn(async () => {
        if (phase === "old") {
          return [
            { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, command: "-zsh", executableName: "zsh", state: "S" },
            { pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, command: "agy --no-server --agent openrig-lead", executableName: "agy", state: "S", startedAt: oldStartedAt },
          ];
        }
        if (phase === "shell") {
          return [{ pid: 1000, ppid: 1, pgid: 1000, tpgid: 1000, command: "-zsh", executableName: "zsh", state: "S" }];
        }
        return [
          { pid: 1000, ppid: 1, pgid: 1000, tpgid: 2002, command: "-zsh", executableName: "zsh", state: "S" },
          { pid: 2002, ppid: 1000, pgid: 2002, tpgid: 2002, command: "agy --no-server --agent openrig-lead --conversation " + CONV_ID, executableName: "agy", state: "S", startedAt: newStartedAt },
        ];
      });

      const signalPid = vi.fn(async () => {
        phase = "shell";
        return { ok: true as const };
      });

      const antigravityLauncher: InPlaceAntigravityLauncher = {
        homeDir: fakeHome,
        readSidecar: () => ({
          source: ANTIGRAVITY_STATUSLINE_SOURCE,
          conversation_id: CONV_ID,
          session_name: "lead@demo",
          occupant_generation: "gen-1",
          agent_state: "idle",
          tool_confirmation_pending: sidecarPending,
          sampled_at: new Date(phase === "new" ? nowMs + 3_000 : nowMs - 1_000).toISOString(),
        }),
        prepareRestart: vi.fn(async (_binding, opts) => ({
          ok: true as const,
          command: `agy --no-server --settings ${openrigHome}/settings.json --agent openrig-lead --conversation ${opts.conversationId}`,
          core: `agy --no-server --agent openrig-lead --conversation ${opts.conversationId}`,
          agentName: "openrig-lead",
          settingsPath: `${openrigHome}/settings.json`,
          appliedLaunch: {
            runtime: "antigravity",
            axis: "permission",
            state: "observed",
            value: "accept-edits",
            reason: "emitted_launch_arguments",
          },
          warnings: [],
        })),
        sendRestartCommand: vi.fn(async () => {
          nowMs += 2_000;
          newStartedAt = new Date(nowMs).toISOString();
          phase = "new";
          return { ok: true as const, resumeToken: CONV_ID, resumeType: "antigravity_id" };
        }),
        verifyRestartInPane: vi.fn(async () => ({ ok: true as const, resumeToken: CONV_ID, resumeType: "antigravity_id" })),
      };

      const tmux = {
        listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 120, height: 40, command: "zsh", pid: 1000 }]),
        getPanePid: vi.fn(async () => 1000),
        getPaneCommand: vi.fn(async () => (phase === "shell" ? "zsh" : "agy")),
        getSessionEnv: vi.fn(async () => null),
        signalPid,
        setRemainOnExit: vi.fn(async () => ({ ok: true as const })),
        signalPaneProcess: vi.fn(async () => ({ ok: true as const })),
        isPaneDead: vi.fn(async () => false),
        respawnPane: vi.fn(async () => ({ ok: true as const })),
        getPaneLocalOption: vi.fn(async () => "off"),
        restorePaneOption: vi.fn(async () => ({ ok: true as const })),
        capturePaneHistory: vi.fn(async () => ""),
        capturePaneHistoryParts: vi.fn(async () => null),
        capturePaneContent: vi.fn(async () => paneText),
      };

      const restarter = new AntigravityInPlaceRestart({
        db,
        sessionRegistry: registry,
        eventBus,
        tmux: tmux as never,
        antigravity: antigravityLauncher,
        listProcesses,
        timing: { pollMs: 5, timeoutMs: 100, sleep: async () => {} },
        now: () => new Date(nowMs),
        homeDir: fakeHome,
      });

      const target: AntigravityRestartTarget = {
        seat: { rigId: rig.id, rigName: "demo", logicalId: "core.lead", nodeId: node.id },
        sessionId: session.id,
        sessionName: "lead@demo",
        saved: { model: "gemini-4-neon", effort: "high", effortSource: "seat_choice", posture: "accept-edits" },
        binding: {
          id: "b-1",
          nodeId: node.id,
          attachmentType: "tmux",
          tmuxSession: "lead@demo",
          tmuxWindow: "0",
          tmuxPane: "%1",
          cmuxWorkspace: null,
          cmuxSurface: null,
          updatedAt: "",
          cwd: workDir,
          launchGeneration: "gen-1",
          model: "gemini-4-neon",
          effort: "high",
        },
      };

      // 1. Read-only plan returns deterministic fingerprint + DB path + mandatory agentName.
      const plan = await restarter.plan(target);
      expect(plan.ok).toBe(true);
      if (!plan.ok) throw new Error("expected plan");
      expect(plan.planOnly).toBe(true);
      expect(plan.paneShape).toBe("shell_backed");
      expect(plan.launch.agentName).toBe("openrig-lead");
      expect(plan.fingerprint).toMatch(/^[0-9a-f]{24}$/);

      // 2. Missing fingerprint -> plan_required.
      const noFp = await restarter.execute(target, { reason: "refresh", operator: "op", seenStartedSeq: 0, fingerprint: null });
      expect(noFp).toMatchObject({ ok: false, code: "plan_required" });

      // 3. Stale fingerprint -> plan_changed.
      const badFp = await restarter.execute(target, { reason: "refresh", operator: "op", seenStartedSeq: 0, fingerprint: "000000000000000000000000" });
      expect(badFp).toMatchObject({ ok: false, code: "plan_changed" });

      // 4. Active prompt card or unsent draft -> not_idle (nothing signalled!).
      paneText = PROMPT_AGY_PANE;
      const promptRefusal = await restarter.execute(target, { reason: "refresh", operator: "op", seenStartedSeq: 0, fingerprint: plan.fingerprint });
      expect(promptRefusal).toMatchObject({ ok: false, code: "not_idle" });
      expect(signalPid).not.toHaveBeenCalled();

      paneText = DRAFT_AGY_PANE;
      const draftRefusal = await restarter.execute(target, { reason: "refresh", operator: "op", seenStartedSeq: 0, fingerprint: plan.fingerprint });
      expect(draftRefusal).toMatchObject({ ok: false, code: "not_idle" });
      expect(signalPid).not.toHaveBeenCalled();

      paneText = IDLE_AGY_PANE;
      sidecarPending = true;
      const pendingRefusal = await restarter.execute(target, { reason: "refresh", operator: "op", seenStartedSeq: 0, fingerprint: plan.fingerprint });
      expect(pendingRefusal).toMatchObject({ ok: false, code: "not_idle" });
      sidecarPending = false;

      // 5. Fail-closed workspace mismatch -> resume_target_unverified.
      const otherDir = path.join(tmpDir, "other-workspace");
      fs.mkdirSync(otherDir, { recursive: true });
      const mismatchPlan = await restarter.plan({ ...target, binding: { ...target.binding, cwd: otherDir } });
      expect(mismatchPlan).toMatchObject({ ok: false, code: "resume_target_unverified" });

      // 6. Execute succeeds, enters/publishes launch fence, restarts PID 1001 -> 2002.
      const executed = await restarter.execute(target, {
        reason: "apply settings",
        operator: "op",
        seenStartedSeq: restarter.latestStartedSeq(node.id),
        fingerprint: plan.fingerprint,
      });
      expect(executed.ok).toBe(true);
      if (!executed.ok) throw new Error("expected executed");
      expect(executed.outcome).toBe("restarted");
      expect(executed.oldProcess.pid).toBe(1001);
      expect(executed.newProcess?.pid).toBe(2002);
      expect(executed.conversation.observed).toBe(CONV_ID);
      expect(executed.stop?.path).toBe("graceful");

      // 7. Verify confirms replacement still running in pane on matching UUID.
      const verified = await restarter.verify(target);
      expect(verified).toMatchObject({
        ok: true,
        runtime: "antigravity",
        cutover: { state: "verified" },
        conversation: { state: "same", requested: CONV_ID, observed: CONV_ID },
      });
    });

    it("holds remain-on-exit and respawns direct_native panes, restoring remain-on-exit after verification", async () => {
      const { rig, node, session } = setupSeat("antigravity");
      createFakeConversationDb(fakeHome, CONV_ID, workDir);

      let nowMs = Date.parse("2026-12-25T12:00:00.000Z");
      const oldStartedAt = new Date(nowMs - 30_000).toISOString();
      const newStartedAt = new Date(nowMs + 1_000).toISOString();
      let remainOnExit: string | null = "off";
      let dead = false;
      let respawned = false;

      const restarter = new AntigravityInPlaceRestart({
        db,
        sessionRegistry: registry,
        eventBus,
        tmux: {
          listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 120, height: 40, command: "agy", pid: respawned ? 2005 : 1005 }]),
          getPanePid: vi.fn(async () => (respawned ? 2005 : 1005)),
          getPaneCommand: vi.fn(async () => "agy"),
          getSessionEnv: vi.fn(async () => null),
          signalPid: vi.fn(async () => ({ ok: true as const })),
          setRemainOnExit: vi.fn(async (_p, on) => { remainOnExit = on ? "on" : "off"; return { ok: true as const }; }),
          signalPaneProcess: vi.fn(async () => { dead = true; return { ok: true as const }; }),
          isPaneDead: vi.fn(async () => dead),
          respawnPane: vi.fn(async () => { dead = false; respawned = true; return { ok: true as const }; }),
          getPaneLocalOption: vi.fn(async () => remainOnExit),
          restorePaneOption: vi.fn(async (_p, _o, val) => { remainOnExit = val; return { ok: true as const }; }),
          capturePaneHistory: vi.fn(async () => ""),
          capturePaneHistoryParts: vi.fn(async () => null),
          capturePaneContent: vi.fn(async () => IDLE_AGY_PANE),
        } as never,
        antigravity: {
          homeDir: fakeHome,
          readSidecar: () => ({
            source: ANTIGRAVITY_STATUSLINE_SOURCE,
            conversation_id: CONV_ID,
            session_name: "lead@demo",
            occupant_generation: "gen-1",
            agent_state: "idle",
            tool_confirmation_pending: false,
            sampled_at: new Date(respawned ? nowMs + 2_000 : nowMs - 1_000).toISOString(),
          }),
          prepareRestart: vi.fn(async (_b, opts) => ({
            ok: true as const,
            command: `agy --no-server --agent openrig-lead --conversation ${opts.conversationId}`,
            core: `agy --no-server --agent openrig-lead --conversation ${opts.conversationId}`,
            agentName: "openrig-lead",
            settingsPath: `${openrigHome}/settings.json`,
            appliedLaunch: { runtime: "antigravity", axis: "permission", state: "observed", value: "accept-edits", reason: "emitted_launch_arguments" },
            warnings: [],
          })),
          sendRestartCommand: vi.fn(async () => ({ ok: true as const })),
          verifyRestartInPane: vi.fn(async () => ({ ok: true as const, resumeToken: CONV_ID, resumeType: "antigravity_id" })),
        },
        listProcesses: vi.fn(async () =>
          respawned
            ? [{ pid: 2005, ppid: 1, pgid: 2005, tpgid: 2005, command: "agy --no-server --agent openrig-lead", executableName: "agy", state: "S", startedAt: newStartedAt }]
            : [{ pid: 1005, ppid: 1, pgid: 1005, tpgid: 1005, command: "agy --no-server --agent openrig-lead", executableName: "agy", state: "S", startedAt: oldStartedAt }],
        ),
        timing: { pollMs: 5, timeoutMs: 100, sleep: async () => {} },
        now: () => new Date(nowMs),
        homeDir: fakeHome,
      });

      const target: AntigravityRestartTarget = {
        seat: { rigId: rig.id, rigName: "demo", logicalId: "core.lead", nodeId: node.id },
        sessionId: session.id,
        sessionName: "lead@demo",
        saved: { model: "gemini-4-neon", effort: null, posture: "accept-edits" },
        binding: {
          id: "b-1",
          nodeId: node.id,
          attachmentType: "tmux",
          tmuxSession: "lead@demo",
          tmuxWindow: "0",
          tmuxPane: "%1",
          cmuxWorkspace: null,
          cmuxSurface: null,
          updatedAt: "",
          cwd: workDir,
          launchGeneration: "gen-1",
        },
      };

      const plan = await restarter.plan(target);
      expect(plan.ok).toBe(true);
      if (!plan.ok) throw new Error("expected direct_native plan");
      expect(plan.paneShape).toBe("direct_native");

      const executed = await restarter.execute(target, {
        reason: "direct restart",
        operator: "op",
        seenStartedSeq: 0,
        fingerprint: plan.fingerprint,
      });
      expect(executed).toMatchObject({ ok: true, outcome: "restarted", newProcess: { pid: 2005 } });
      expect(remainOnExit).toBe("off");
    });
  });

  describe("set-effort sidecar verification, observed effortSource semantics, and launchGeneration propagation", () => {
    it("supports set-effort & effortReport using statusLine sidecar path (NOT transcript_path) and keeps observed effortSource honest", async () => {
      const { rig, node } = setupSeat("antigravity");
      const store = new ContextUsageStore(db, { stateDir: openrigHome });
      const sidecarPath = store.getSidecarPath("lead@demo");
      fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
      const processStart = new Date(Date.now() - 10_000).toISOString();
      const sampledAt = new Date(Date.now() - 1_000).toISOString();

      // Deliberately point transcript_path at a non-existent file to prove effortReport reads sidecarPath!
      fs.writeFileSync(
        sidecarPath,
        JSON.stringify({
          source: ANTIGRAVITY_STATUSLINE_SOURCE,
          conversation_id: CONV_ID,
          session_id: CONV_ID,
          session_name: "lead@demo",
          occupant_generation: "gen-1",
          transcript_path: "/nonexistent/transcript_full.jsonl",
          model: { id: "gemini-4-neon", effort: "xhigh" },
          cli_version: "1.6.4",
          agent_state: "idle",
          sampled_at: sampledAt,
        }),
        "utf8",
      );

      const lifecycle = new SeatLifecycleService({
        db,
        rigRepo,
        sessionRegistry: registry,
        eventBus,
        tmuxAdapter: {
          hasSession: vi.fn(async () => true),
          probeSession: vi.fn(async () => ({ state: "present" as const })),
          getPanePid: vi.fn(async () => 1000),
        } as never,
        listProcesses: async () => [
          { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, command: "-zsh", executableName: "zsh" },
          { pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, command: "agy --no-server --model gemini-4-neon --effort xhigh", executableName: "agy", startedAt: processStart },
        ],
        transcripts: {
          readSidecar: store.readSidecar.bind(store),
          getSidecarPath: store.getSidecarPath.bind(store),
          readCodexTranscriptPathForSession: () => null,
        },
      });

      const setRes = await lifecycle.setEffort({
        seatRef: "lead@demo",
        effort: "high",
        reason: "tune effort",
        operator: "op",
      });
      expect(setRes).toMatchObject({ ok: true, runtime: "antigravity", changed: true, saved: { effective: "high", source: "seat_choice" } });

      const report = await lifecycle.effortReport("lead@demo");
      expect(report.ok).toBe(true);
      if (!report.ok) throw new Error("expected effortReport");
      expect(report.emitted).toMatchObject({ state: "observed", value: "xhigh", matchesSaved: false });
      expect(report.observed).toMatchObject({
        state: "observed",
        value: "xhigh",
        source: "Antigravity statusLine sidecar",
        matchesEmitted: true,
      });

      // Observed vs configured effortSource: when observed ("xhigh") differs from seat_choice ("high"),
      // node inventory MUST label effortSource as "observed", NEVER "seat_choice"!
      const [entry] = getNodeInventoryWithContext(db, rig.id, store);
      expect(entry?.effort).toBe("xhigh");
      expect(entry?.effortSource).toBe("observed");

      // Effort-free model clears stale configured effort with effortSource: "observed".
      fs.writeFileSync(
        sidecarPath,
        JSON.stringify({
          source: ANTIGRAVITY_STATUSLINE_SOURCE,
          conversation_id: CONV_ID,
          session_id: CONV_ID,
          session_name: "lead@demo",
          occupant_generation: "gen-1",
          model: { id: "gemini-pro-orchestrator", effort: null },
          agent_state: "idle",
          sampled_at: sampledAt,
        }),
        "utf8",
      );
      const updated = attachAntigravityObservedFields(db, { ...entry!, effort: "high", effortSource: "seat_choice" }, store);
      expect(updated.effort).toBeNull();
      expect(updated.effortSource).toBe("observed");
    });

    it("propagates launchGeneration + tmuxPane + resumeToken on reconcileStartupReadiness and continueStartup", async () => {
      const { node, session } = setupSeat("antigravity");
      db.prepare("UPDATE sessions SET startup_status = 'attention_required' WHERE id = ?").run(session.id);
      eventBus.emit({
        type: "node.startup_failed",
        rigId: node.rigId,
        nodeId: node.id,
        sessionId: session.id,
        sessionName: "lead@demo",
        stage: "readiness_check",
        hasPendingWork: false,
        reason: "waiting for trust",
        recovery: "attention_required",
      } as never);

      const checkReady = vi.fn(async () => ({ ready: true as const }));
      const adapter: Partial<RuntimeAdapter> = {
        runtime: "antigravity",
        checkReady,
      };

      const transport = new SessionTransport({
        db,
        rigRepo,
        sessionRegistry: registry,
        tmuxAdapter: {} as never,
        eventBus,
        runtimeAdapters: { antigravity: adapter as RuntimeAdapter },
      });
      const reconciled = await transport.reconcileStartupReadiness("lead@demo");
      expect(reconciled).toBe(true);
      expect(checkReady).toHaveBeenCalledWith(
        expect.objectContaining({
          tmuxPane: "%1",
          launchGeneration: "gen-1",
        }),
        expect.objectContaining({ resumeToken: CONV_ID }),
      );

      // Also verify SeatLifecycleService.continueStartup propagates launchGeneration & resumeToken.
      checkReady.mockClear();
      db.prepare("UPDATE sessions SET startup_status = 'attention_required' WHERE id = ?").run(session.id);
      db.prepare(
        "INSERT OR REPLACE INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'antigravity')",
      ).run(node.id);

      const lifecycle = new SeatLifecycleService({
        db,
        rigRepo,
        sessionRegistry: registry,
        eventBus,
        tmuxAdapter: {
          listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 120, height: 40 }]),
        } as never,
        runtimeAdapters: { antigravity: adapter as RuntimeAdapter },
        startupOrchestrator: {
          pendingStartupContext: vi.fn(() => ({ mode: "fresh", eventSeq: 1 })),
          startNode: vi.fn(async () => ({ ok: true, status: "ready" })),
        } as never,
      });

      await lifecycle.continueStartup("lead@demo");
      expect(checkReady).toHaveBeenCalledWith(
        expect.objectContaining({ launchGeneration: "gen-1" }),
        expect.objectContaining({ resumeToken: CONV_ID }),
      );
    });
  });

  describe("Handover (fresh / rebuild / fork refusal), ROUTE_DECLARATIONS, set-runtime, and restore dead-shell detection", () => {
    it("declares Antigravity capabilities in ROUTE_DECLARATIONS and refuses native fork cleanly on dry-run and execute", async () => {
      expect(declaredCapabilities("typed", "antigravity")).toEqual({
        observe: { dialog: "supported", turnStart: "not-supported" },
        control: { submit: "supported" },
        nativeIdentity: { sessionId: "supported", resume: "supported" },
        continuity: { managedCompaction: "not-supported", restorePacketConfirmation: "not-supported", fork: "not-supported" },
      });

      setupSeat("antigravity");
      const handover = new SeatHandoverService({
        db,
        rigRepo,
        sessionRegistry: registry,
        discoveryRepo,
        eventBus,
        tmuxAdapter: {
          hasSession: vi.fn(async () => true),
          probeSession: vi.fn(async () => ({ state: "present" as const })),
          listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 120, height: 40 }]),
        } as never,
      });

      const dryFork = await handover.handover({
        seatRef: "lead@demo",
        reason: "try fork",
        source: "fork:lead@demo",
        dryRun: true,
      });
      expect(dryFork).toMatchObject({ ok: false, code: "source_not_supported" });

      const execFork = await handover.handover({
        seatRef: "lead@demo",
        reason: "try fork",
        source: "fork:lead@demo",
        dryRun: false,
      });
      expect(execFork).toMatchObject({ ok: false, code: "source_not_supported" });
    });

    it("supports fresh and rebuild handover for Antigravity seats", async () => {
      setupSeat("antigravity");
      const newConvId = "11111111-2222-4333-8444-555555555555";
      const launchHarness = vi.fn(async () => ({
        ok: true as const,
        resumeToken: newConvId,
        resumeType: "antigravity_id",
      }));
      const adapter: Partial<RuntimeAdapter> = {
        runtime: "antigravity",
        launchHarness,
        checkReady: vi.fn(async () => ({ ready: true as const })),
      };

      const tmux = {
        hasSession: vi.fn(async () => true),
        probeSession: vi.fn(async () => ({ state: "present" as const })),
        listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 120, height: 40 }]),
        getPanePid: vi.fn(async () => 1000),
        getPaneCommand: vi.fn(async () => "zsh"),
        getDefaultShell: vi.fn(async () => "/bin/zsh"),
        getSessionEnv: vi.fn(async () => null),
        setSessionEnv: vi.fn(async () => ({ ok: true as const })),
        setRemainOnExit: vi.fn(async () => ({ ok: true as const })),
        signalPaneProcess: vi.fn(async () => ({ ok: true as const })),
        isPaneDead: vi.fn(async () => true),
        respawnPane: vi.fn(async () => ({ ok: true as const })),
        capturePaneScreen: vi.fn(async () => IDLE_AGY_PANE),
        capturePaneContent: vi.fn(async () => IDLE_AGY_PANE),
        sendText: vi.fn(async () => ({ ok: true as const })),
        sendKeys: vi.fn(async () => ({ ok: true as const })),
      };

      const handover = new SeatHandoverService({
        db,
        rigRepo,
        sessionRegistry: registry,
        discoveryRepo,
        eventBus,
        tmuxAdapter: tmux as never,
        runtimeAdapters: { antigravity: adapter as RuntimeAdapter },
        exitPollMs: 1,
        exitTimeoutMs: 20,
      } as never);

      const freshRes = await handover.handover({
        seatRef: "lead@demo",
        reason: "fresh rollover",
        source: "fresh",
      });
      expect(freshRes.ok).toBe(true);
      expect(launchHarness).toHaveBeenCalledTimes(1);

      const rebuildPlan = await handover.handover({
        seatRef: "lead@demo",
        reason: "rebuild rollover",
        source: "rebuild",
        dryRun: true,
      });
      expect(rebuildPlan.ok).toBe(true);
    });

    it("switches runtimes to/from antigravity via set-runtime with per-seat permissions.json and zero SQLite node_permission_selections writes", async () => {
      const { rig, node } = setupSeat("claude-code");
      const materials = planRuntimeSwitchMaterials({
        db,
        node: rigRepo.getRig(rig.id)!.nodes[0]!,
        rigName: "demo",
        canonicalSession: "lead@demo",
        runtime: "antigravity",
        explicit: { model: "gemini-4-neon", effort: "high" },
        saved: null,
        openrigHome,
      });
      expect(materials.settings.model).toEqual({ value: "gemini-4-neon", source: "explicit" });
      expect(materials.settings.effort).toEqual({ value: "high", source: "explicit" });

      const agyAdapter: Partial<RuntimeAdapter> = {
        runtime: "antigravity",
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        launchHarness: vi.fn(async () => ({ ok: true as const, resumeToken: CONV_ID, resumeType: "antigravity_id" })),
        checkReady: vi.fn(async () => ({ ready: true as const })),
      };

      let switchService!: SeatRuntimeSwitchService;
      const tmux = {
        listPanes: vi.fn(async (sess: string) =>
          sess === "lead@demo"
            ? [{ id: "%1", active: true, width: 120, height: 40 }]
            : [{ id: "%2", active: true, width: 120, height: 40 }],
        ),
        listWindows: vi.fn(async () => [{ index: 0, name: "main", active: true }]),
        createSession: vi.fn(async () => ({ ok: true as const })),
        getDefaultShell: vi.fn(async () => "/bin/zsh"),
        getPaneCommand: vi.fn(async () => "zsh"),
        capturePaneScreen: vi.fn(async () => IDLE_AGY_PANE),
        capturePaneContent: vi.fn(async () => IDLE_AGY_PANE),
        probeSession: vi.fn(async () => ({ state: "present" as const })),
        sendText: vi.fn(async (sess: string) => {
          // Simulate staged successor confirming the handover immediately.
          if (sess.startsWith("openrig-switch-")) {
            const row = db
              .prepare("SELECT id, successor_generation FROM seat_runtime_switches WHERE staging_session = ?")
              .get(sess) as { id: string; successor_generation: string } | undefined;
            if (row) {
              switchService.confirm({
                seatRef: "core-lead@demo",
                switchId: row.id,
                note: "ready on antigravity",
                actorSession: "lead@demo",
                generation: row.successor_generation,
              });
            }
          }
          return { ok: true as const };
        }),
        sendKeys: vi.fn(async () => ({ ok: true as const })),
        swapRuntimeSwitchPanes: vi.fn(async () => ({ ok: true as const })),
        setRuntimeSwitchEnvironment: vi.fn(async () => ({ ok: true as const })),
        getSessionEnv: vi.fn(async () => null),
        setSessionEnv: vi.fn(async () => ({ ok: true as const })),
        setRemainOnExit: vi.fn(async () => ({ ok: true as const })),
        signalPaneProcess: vi.fn(async () => ({ ok: true as const })),
        isPaneDead: vi.fn(async () => true),
        killSession: vi.fn(async () => ({ ok: true as const })),
        finishLaunchBinding: vi.fn(),
      };

      switchService = new SeatRuntimeSwitchService({
        db,
        rigRepo,
        sessionRegistry: registry,
        discoveryRepo,
        eventBus,
        tmuxAdapter: tmux as never,
        runtimeAdapters: { antigravity: agyAdapter as RuntimeAdapter },
        openrigHome,
        confirmPollMs: 5,
        sleep: async () => {},
      });

      // Refuse accountHome on antigravity.
      const badHome = await switchService.setRuntime({
        seatRef: "lead@demo",
        runtime: "antigravity",
        reason: "bad account home",
        accountHome: tmpDir,
        dryRun: true,
      });
      expect(badHome).toMatchObject({ ok: false, code: "invalid_runtime_settings" });

      // Dry run validates Antigravity permission mode.
      const dryRun = await switchService.setRuntime({
        seatRef: "lead@demo",
        runtime: "antigravity",
        reason: "move to agy",
        permissionMode: "auto",
        dryRun: true,
      });
      expect(dryRun).toMatchObject({
        ok: true,
        dryRun: true,
        from: "claude-code",
        to: "antigravity",
        permission: { mode: "auto", source: "explicit" },
      });

      // Full execute commits runtime=antigravity, writes permissions.json, and writes ZERO antigravity rows to SQLite!
      const executed = await switchService.setRuntime({
        seatRef: "lead@demo",
        runtime: "antigravity",
        reason: "move to agy",
        permissionMode: "auto",
        confirmTimeoutMs: 2_000,
      });
      expect(executed).toMatchObject({ ok: true, dryRun: false, changed: true, to: "antigravity" });

      const sqlitePermRows = db.prepare("SELECT * FROM node_permission_selections WHERE node_id = ?").all(node.id);
      expect(sqlitePermRows).toHaveLength(0);

      const permFile = antigravityPermissionsFilePath({ rigId: rig.id, logicalId: "core.lead" }, openrigHome);
      expect(readAntigravitySeatPermissions(permFile)).toMatchObject({ mode: "auto" });
    });

    it("detects a dead Antigravity seat sitting at an idle shell in RestoreOrchestrator instead of counting it as running", async () => {
      const { rig, node } = setupSeat("antigravity");
      const snapshotRepo = new SnapshotRepository(db);
      const checkpointStore = new CheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db,
        rigRepo,
        sessionRegistry: registry,
        eventBus,
        snapshotRepo,
        checkpointStore,
      });
      const captured = snapshotCapture.captureSnapshot(rig.id, "manual");
      const tmux = {
        hasSession: vi.fn(async () => true),
        listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 120, height: 40 }]),
        getPanePid: vi.fn(async () => 1000),
        getPaneCommand: vi.fn(async () => "zsh"),
      };
      const nodeLauncher = new NodeLauncher({
        db,
        rigRepo,
        sessionRegistry: registry,
        eventBus,
        tmuxAdapter: tmux as never,
      });

      const orchestrator = new RestoreOrchestrator({
        db,
        rigRepo,
        snapshotRepo,
        checkpointStore,
        snapshotCapture,
        nodeLauncher,
        sessionRegistry: registry,
        eventBus,
        tmuxAdapter: tmux as never,
        claudeResume: { canResume: () => false } as never,
        codexResume: { canResume: () => false } as never,
        listProcesses: async () => [
          { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1000, command: "-zsh", executableName: "zsh", startedAt: "2026-12-25T10:00:00Z" },
        ],
      });

      const res = await orchestrator.launchSingleNode(rig.id, "core.lead", { snapshotId: captured.id });
      expect(res.ok).toBe(true);
      if (res.ok) {
        // Dead seat at bare shell must NOT be classified as alreadyRunning!
        expect(res.alreadyRunning).toHaveLength(0);
        expect(res.launched).toEqual(expect.arrayContaining([
          expect.objectContaining({
            nodeId: node.id,
            status: "attention_required",
            error: expect.stringMatching(/holds an idle shell/),
          }),
        ]));
      }
    });
  });
});
