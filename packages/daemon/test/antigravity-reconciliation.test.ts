import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { ANTIGRAVITY_STATUSLINE_SOURCE } from "../src/adapters/antigravity-launch.js";
import { ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { AgentActivityStore, latestHookWaitsOnPerson } from "../src/domain/agent-activity-store.js";
import { readAntigravitySelfReportEvidence, type AntigravitySelfReportInput } from "../src/domain/antigravity-activity.js";
import { publishAntigravityLaunchProcess } from "../src/domain/antigravity-seat-lifecycle.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { activityRoutes, publishRecordedHook } from "../src/routes/activity.js";
import { createDaemon } from "../src/startup.js";
import { AGY_CONVERSATION_ID, agyPane } from "./helpers/antigravity-seat.js";
import { closeComposedDaemon } from "./helpers/close-composed-daemon.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@demo";
const TOKEN = "test-hook-token";
const START = Date.parse("2026-12-25T12:00:00.000Z");

describe("Antigravity activity evidence stays verified, ordered and consistent", () => {
  let db: Database.Database;
  let store: AgentActivityStore;
  let registry: SessionRegistry;
  let oracle: SeatActivityService;
  let app: Hono;
  let nodeId: string;
  let sessionId: string;
  let nowMs: number;
  let sidecar: Record<string, unknown> | null;
  let proven: AntigravitySelfReportInput["process"];
  let processes: NativeProcessRow[];

  const iso = (ms = nowMs) => new Date(ms).toISOString();
  const sample = (fields: Record<string, unknown> = {}) => ({
    source: ANTIGRAVITY_STATUSLINE_SOURCE, session_name: SEAT, occupant_generation: "gen-1", conversation_id: AGY_CONVERSATION_ID,
    agent_state: "idle", tool_confirmation_pending: false, sampled_at: iso(), ...fields,
  });

  beforeEach(() => {
    nowMs = START;
    db = createAllMigrationsTestDb();
    const eventBus = new EventBus(db);
    const rigRepo = new RigRepository(db);
    registry = new SessionRegistry(db);
    store = new AgentActivityStore({ db, eventBus, now: () => new Date(nowMs),
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, g) => registry.isOccupantGenerationRegistered(id, g),
      isOccupantContinuedByAdoption: (id, g) => registry.isOccupantContinuedByAdoption(id, g) });
    const rig = rigRepo.createRig("demo");
    nodeId = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: "/tmp" }).id;
    const session = registry.registerClaimedSession(nodeId, SEAT, "launch", "gen-1");
    sessionId = session.id;
    db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sessionId);
    registry.updateBinding(nodeId, { tmuxSession: SEAT, tmuxWindow: "0", tmuxPane: "%1" });
    registry.updateResumeToken(sessionId, "antigravity_id", AGY_CONVERSATION_ID, "hook");
    proven = { pid: 1001, startedAt: iso(START - 60_000) };
    processes = agyPane(proven.startedAt);
    sidecar = null;
    oracle = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => Math.floor((nowMs - 30_000) / 1000) },
      defaultWindowSeconds: 3,
      now: () => new Date(nowMs),
      selfReportReader: (sessionName, seatNodeId) => readAntigravitySelfReportEvidence({
        sessionName, seatNodeId, process: proven, isAlive: () => true, currentGeneration: "gen-1", now: () => new Date(nowMs),
        readSidecar: () => sidecar ? { ok: true, data: sidecar } : { ok: false },
        activityStore: store,
        publishHookEdge: (edge) => {
          const recorded = store.recordHookEvent(edge);
          if (recorded.ok) publishRecordedHook(oracle, { seatNodeId, sessionName, runtime: edge.runtime, activity: recorded.activity });
        },
      }),
    });
    oracle.declareRungInventory({ seatNodeId: nodeId, sessionName: SEAT }, ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY);
    app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ agentActivityStore: store, activityHookToken: TOKEN, sessionRegistry: registry, eventBus,
        seatActivityService: oracle, listProcesses: async () => processes })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);
  });

  afterEach(() => { db.close(); });

  const post = async (body: Record<string, unknown>) => {
    const response = await app.request("/api/activity/hooks", { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ sessionName: SEAT, nodeId, runtime: "antigravity", generation: "gen-1", occurredAt: iso(), ...body }) });
    return await response.json() as Record<string, unknown>;
  };
  const hook = (hookEvent: string, extra: Record<string, unknown> = {}) => post({ hookEvent, ...extra });
  const poll = async (advanceMs = 1_000) => { nowMs += advanceMs; await oracle.pollSeat(SEAT); };
  const oracleNeeds = () => oracle.getSeatState(nodeId)!.needsInput;
  const storeWaits = () => latestHookWaitsOnPerson(store.getLatestForNode({ nodeId, sessionName: SEAT }), "antigravity");
  const expectBoth = (reason: string | null) => {
    expect(oracleNeeds()).toEqual({ count: reason ? 1 : 0, reason });
    expect(storeWaits()).toBe(reason !== null);
  };

  describe("P1-5: a self-report needs a proven live process", () => {
    const read = (input: Partial<AntigravitySelfReportInput>) => readAntigravitySelfReportEvidence({
      sessionName: SEAT, seatNodeId: nodeId, process: proven, currentGeneration: "gen-1", isAlive: () => true, now: () => new Date(nowMs),
      readSidecar: () => ({ ok: true, data: sample() }), ...input });
    const verdict = (value: string) => ({ nodeId, sessionName: SEAT, verdict: value, evidenceSource: "pane_process", reason: null, observedAt: iso(),
      evidence: { registeredPane: "%1", observedPid: 1000, observedPanePid: 1000, observedCommand: "zsh", matchedLayer: null } }) as never;

    it("reports idle only with one, whatever the pane verdict says", () => {
      expect(read({})).toMatchObject({ activity: "idle-at-prompt" });
      expect(read({ verdict: verdict("unconfirmed") })).toMatchObject({ activity: "idle-at-prompt" });
      for (const missing of [null, undefined, verdict("unconfirmed"), verdict("verified")]) {
        expect(read({ process: null, verdict: missing })).toBeNull();
      }
      expect(read({ verdict: verdict("mismatch") })).toBeNull();
      expect(read({ process: { pid: 1001, startedAt: "" } })).toBeNull();
      expect(read({ isAlive: () => false })).toBeNull();
    });

    it("refuses the sample a same-generation restart left behind", () => {
      const before = sample({ sampled_at: iso(nowMs - 5_000) });
      expect(read({ process: { pid: 2002, startedAt: iso(nowMs - 2_000) }, readSidecar: () => ({ ok: true, data: before }) })).toBeNull();
    });

    it("refuses a sample whose owner can't be verified", () => {
      expect(read({ currentGeneration: null })).toBeNull();
      for (const fields of [{ session_name: null }, { session_name: "other@demo" }, { occupant_generation: null }, { occupant_generation: "gen-0" }]) {
        expect(read({ readSidecar: () => ({ ok: true, data: sample(fields) }) })).toBeNull();
      }
    });

    it("is what the composed daemon wires: an idle sidecar with no agy in the pane reports nothing", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-daemon-"));
      const saved = { home: process.env.OPENRIG_HOME, kernel: process.env.OPENRIG_NO_KERNEL };
      process.env.OPENRIG_HOME = home;
      process.env.OPENRIG_NO_KERNEL = "1";
      const daemon = await createDaemon({ dbPath: ":memory:", cmuxExec: async () => "",
        tmuxExec: async (command) => command.includes("pane_pid") ? String(process.pid) : "" });
      try {
        const { rigRepo, sessionRegistry, seatActivityService, contextUsageStore } = daemon.deps;
        const rig = rigRepo.createRig("demo");
        const node = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity" });
        const session = sessionRegistry.registerSession(node.id, SEAT);
        sessionRegistry.updateStatus(session.id, "running");
        sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%1" });
        const file = contextUsageStore!.getSidecarPath(SEAT);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(sample({ sampled_at: new Date().toISOString(),
          occupant_generation: sessionRegistry.currentOccupantTenure(node.id)!.generationUuid })));
        seatActivityService!.declareRungInventory({ seatNodeId: node.id, sessionName: SEAT }, ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY);
        await seatActivityService!.pollSeat(SEAT);
        expect(seatActivityService!.getSeatState(node.id)).toMatchObject({ activity: "unknown", decidedBy: null });
      } finally {
        await closeComposedDaemon(daemon);
        for (const [key, value] of [["OPENRIG_HOME", saved.home], ["OPENRIG_NO_KERNEL", saved.kernel]] as const) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });

  describe("P1-6: a dropped permission edge reaches the store and the oracle alike", () => {
    it("raises a dropped rising edge in both", async () => {
      await hook("PreInvocation");
      nowMs += 1_000;
      sidecar = sample({ agent_state: "tool_use", tool_confirmation_pending: true });
      await poll();
      expectBoth("permission_prompt");
    });

    it("keeps a dropped clearing edge cleared through repeated unread polls", async () => {
      await hook("PreInvocation");
      nowMs += 1_000;
      await hook("PermissionPromptConfirmed", { subtype: "tool_confirmation" });
      expectBoth("permission_prompt");
      nowMs += 1_000;
      sidecar = sample({ agent_state: "working" });
      await poll();
      expectBoth(null);
      sidecar = null;
      for (let i = 0; i < 4; i++) await poll();
      expectBoth(null);
    });

    it("never touches an ask_question, and raises it again when a permission prompt over it clears", async () => {
      await hook("PreToolUse", { subtype: "ask_question" });
      nowMs += 1_000;
      sidecar = sample({ agent_state: "tool_use" });
      await poll();
      expectBoth("elicitation_dialog");

      // Relayed confirmation, dropped clearing.
      await hook("PermissionPromptConfirmed", { subtype: "tool_confirmation" });
      expectBoth("permission_prompt");
      nowMs += 1_000;
      sidecar = sample({ agent_state: "tool_use" });
      await poll();
      expectBoth("elicitation_dialog");

      // Both edges relayed.
      await hook("PermissionPromptConfirmed", { subtype: "tool_confirmation" });
      nowMs += 1_000;
      await hook("PermissionPromptCleared", { subtype: "tool_confirmation" });
      expectBoth("elicitation_dialog");
      sidecar = null;
      for (let i = 0; i < 3; i++) await poll();
      expectBoth("elicitation_dialog");

      nowMs += 1_000;
      await hook("PostToolUse", { subtype: "ask_question" });
      expectBoth(null);
    });
  });

  describe("P1-6: an open ask_question outlives everything that runs beside it", () => {
    const unread = async () => { sidecar = null; for (let i = 0; i < 4; i++) await poll(); };

    it("survives an unrelated tool, its permission prompt and a reconciled clear", async () => {
      await hook("PreToolUse", { subtype: "ask_question" });
      nowMs += 1_000;
      await hook("PreToolUse", { subtype: "run_command" });
      expectBoth("elicitation_dialog");
      nowMs += 1_000;
      await hook("PermissionPromptConfirmed", { subtype: "tool_confirmation" });
      expectBoth("permission_prompt");
      nowMs += 1_000;
      sidecar = sample({ agent_state: "tool_use" });
      await poll();
      expectBoth("elicitation_dialog");
      await unread();
      expectBoth("elicitation_dialog");
    });

    it("survives a relayed clear and many other tools", async () => {
      await hook("PreToolUse", { subtype: "ask_question" });
      for (let i = 0; i < 40; i++) {
        nowMs += 100;
        await hook(i % 2 ? "PostToolUse" : "PreToolUse", { subtype: "run_command" });
      }
      await hook("PermissionPromptConfirmed", { subtype: "tool_confirmation" });
      nowMs += 1_000;
      await hook("PermissionPromptCleared", { subtype: "tool_confirmation" });
      await unread();
      expectBoth("elicitation_dialog");
    });

    it.each([
      ["its answer", "PostToolUse", { subtype: "ask_question" }],
      ["the end of its turn", "Stop", { fullyIdle: true }],
      ["the next turn", "PreInvocation", {}],
    ])("is over after %s, and nothing later raises it again", async (_name, event, extra) => {
      await hook("PreToolUse", { subtype: "ask_question" });
      nowMs += 1_000;
      await hook("Stop", { fullyIdle: false });
      expectBoth("elicitation_dialog");
      nowMs += 1_000;
      await hook(event, extra);
      expectBoth(null);
      nowMs += 1_000;
      await hook("PermissionPromptConfirmed", { subtype: "tool_confirmation" });
      nowMs += 1_000;
      sidecar = sample({ agent_state: "working" });
      await poll();
      await unread();
      expectBoth(null);
    });
  });

  describe("P1-7: a newer hook boundary outranks an older statusLine sample", () => {
    it("reads running right after PreInvocation, until a strictly newer sample", async () => {
      sidecar = sample();
      await poll();
      expect(oracle.getSeatState(nodeId)).toMatchObject({ activity: "idle-at-prompt", decidedBy: "self-report" });

      await hook("PreInvocation");
      expect(oracle.getSeatState(nodeId)).toMatchObject({ activity: "working", decidedBy: "lifecycle-hooks" });
      await poll();
      expect(oracle.getSeatState(nodeId)).toMatchObject({ activity: "working", decidedBy: "lifecycle-hooks" });

      sidecar = sample();
      await poll();
      expect(oracle.getSeatState(nodeId)).toMatchObject({ activity: "idle-at-prompt", decidedBy: "self-report" });
    });

    it("reads idle after Stop over an older working sample, and never revives a sample its hook superseded", async () => {
      sidecar = sample({ agent_state: "working" });
      await poll();
      await hook("Stop", { fullyIdle: true });
      expect(oracle.getSeatState(nodeId)).toMatchObject({ activity: "idle-at-prompt", decidedBy: "lifecycle-hooks" });

      sidecar = sample();
      await poll();
      await hook("PreInvocation");
      nowMs += 11 * 60_000; // the working hook has aged out; the idle sample from before it says nothing about now
      expect(oracle.getSeatState(nodeId)).toMatchObject({ activity: "unknown" });
    });
  });

  describe("P1-9: the launch fence decides whose identity counts", () => {
    const OTHER = "11111111-2222-4333-8444-555555555555";
    const identity = (hookPid?: number) => post({ eventFamily: "session_identity", sessionId: OTHER, ...(hookPid ? { hookPid } : {}) });
    const token = () => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_token: string }).resume_token;
    const relay = (pid: number, ppid: number): NativeProcessRow => ({ pid, ppid, command: "node activity-relay.cjs", startedAt: iso() });

    it("refuses every report while a restart is pending", async () => {
      registry.enterLaunchFence(nodeId, "gen-1");
      processes = [...agyPane(proven!.startedAt), relay(1100, 1001)];
      expect(await identity(1100)).toMatchObject({ tokenPersisted: false, code: "fence_pending", retry: true });
      expect(await identity()).toMatchObject({ tokenPersisted: false, code: "fence_pending" });
      expect(token()).toBe(AGY_CONVERSATION_ID);
    });

    it("then admits only the published process's own hooks", async () => {
      registry.enterLaunchFence(nodeId, "gen-1");
      const replacement = iso(START + 1_000);
      registry.recordResumeLaunchProcess(sessionId, AGY_CONVERSATION_ID, { pid: 2002, startedAt: replacement });
      const newPane = agyPane(replacement, { agyPid: 2002 });
      processes = [...newPane, relay(1100, 1), { ...agyPane(proven!.startedAt)[1]!, pid: 1001 }, relay(1101, 1001), relay(2100, 2002)];
      expect(await identity()).toMatchObject({ tokenPersisted: false, code: "unproven_process" });
      expect(await identity(1100)).toMatchObject({ tokenPersisted: false, code: "retired_process" });
      expect(await identity(1101)).toMatchObject({ tokenPersisted: false, code: "retired_process" });
      expect(await identity(9999)).toMatchObject({ tokenPersisted: false, code: "fence_unobserved" });
      expect(token()).toBe(AGY_CONVERSATION_ID);
      expect(await identity(2100)).toMatchObject({ tokenPersisted: true });
      expect(token()).toBe(OTHER);
    });

    it("rebinds to the process a later OpenRig launch proves, and leaves an unfenced seat alone", async () => {
      const launch = { sessionRegistry: registry, nodeId, sessionId, target: "%1", tmux: { getPanePid: async () => 1000 }, listProcesses: async () => processes };
      await publishAntigravityLaunchProcess(launch);
      expect(registry.launchFence(nodeId)).toBeNull();
      registry.enterLaunchFence(nodeId, "gen-1");
      await publishAntigravityLaunchProcess(launch);
      expect(registry.launchFence(nodeId)).toMatchObject({ state: "required", process: { pid: 1001 } });
    });
  });
});
