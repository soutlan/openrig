import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import {
  ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY,
  runtimeRungInventory,
} from "../src/domain/activity-taxonomy.js";
import { AgentActivityStore, hookEventState, latestHookWaitsOnPerson } from "../src/domain/agent-activity-store.js";
import {
  ANTIGRAVITY_SELF_REPORT_SOURCE,
  normalizeAntigravityHookInput,
  readAntigravitySelfReportEvidence,
  shouldSupersedeAntigravityPermissionPrompt,
  type AntigravityHookEdge,
} from "../src/domain/antigravity-activity.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import {
  CROSS_RUNG_CONTRADICTION_WINDOW_MS,
  SeatActivityService,
} from "../src/domain/seat-activity-service.js";
import { classifyPaneRuntimeMatch } from "../src/domain/seat-identity-reconciler.js";
import { activityRoutes, evidenceFromHookActivity, publishRecordedHook } from "../src/routes/activity.js";
import { ANTIGRAVITY_STATUSLINE_SOURCE } from "../src/adapters/antigravity-launch.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const require = createRequire(import.meta.url);
const activityRelay = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  buildOpenRigPayload: (
    providerPayload: Record<string, unknown>,
    env?: Record<string, string | undefined>,
    now?: () => Date,
    argv?: string[],
  ) => Record<string, unknown> | null;
};

const CONV_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
const HOOK_TOKEN = "test-hook-token-antigravity";

describe("Antigravity 3-rung activity, hook normalization, and statusLine reconciliation", () => {
  let db: Database.Database;
  let eventBus: EventBus;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let store: AgentActivityStore;
  let rigId: string;
  let nodeId: string;
  let sessionId: string;
  let tmpDir: string;
  let nowMs: number;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    eventBus = new EventBus(db);
    rigRepo = new RigRepository(db);
    registry = new SessionRegistry(db);
    nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    store = new AgentActivityStore({
      db,
      eventBus,
      now: () => new Date(nowMs),
      resolveOccupantGeneration: (nId) => registry.currentOccupantTenure(nId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nId, g) => registry.isOccupantGenerationRegistered(nId, g),
      isOccupantContinuedByAdoption: (nId, g) => registry.isOccupantContinuedByAdoption(nId, g),
    });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-activity-test-"));
    const rig = rigRepo.createRig("demo");
    rigId = rig.id;
    const node = rigRepo.addNode(rigId, "core.lead", { runtime: "antigravity", cwd: tmpDir });
    nodeId = node.id;
    const session = registry.registerClaimedSession(nodeId, "lead@demo", "launch", "gen-1");
    sessionId = session.id;
    registry.updateBinding(nodeId, { tmuxSession: "lead@demo", tmuxWindow: "0", tmuxPane: "%1" });
  });

  /** The production path for a reconciled edge: recorded by the store, then fed to the oracle as an ingested hook is. */
  const publishTo = (oracle: () => SeatActivityService) => (edge: AntigravityHookEdge) => {
    const recorded = store.recordHookEvent(edge);
    if (recorded.ok) {
      publishRecordedHook(oracle(), { seatNodeId: nodeId, sessionName: "lead@demo", runtime: "antigravity", activity: recorded.activity });
    }
  };

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("declares ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY with positive-only window-sampling and durable lifecycle-hooks", () => {
    expect(runtimeRungInventory("antigravity")).toEqual(ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY);
    expect(ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY).toEqual({
      adapterId: "antigravity-runtime-adapter",
      runtime: "antigravity",
      rungs: [
        { rung: "self-report", lifecycleCoverage: "full", initialTrust: "authoritative" },
        { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative", durableBoundaries: true },
        { rung: "needs-input-chrome", lifecycleCoverage: "full", initialTrust: "authoritative" },
        { rung: "window-sampling", lifecycleCoverage: "partial", initialTrust: "positive-only" },
      ],
    });
  });

  it("forwards Stop fullyIdle & terminationReason in activity-relay.cjs and filters PreInvocation invocationNum !== 0", () => {
    const env = {
      OPENRIG_SESSION_NAME: "lead@demo",
      OPENRIG_NODE_ID: nodeId,
      OPENRIG_RUNTIME: "antigravity",
      OPENRIG_OCCUPANT_GENERATION: "gen-1",
    };

    expect(
      activityRelay.buildOpenRigPayload({ hookEvent: "PreInvocation", invocationNum: 1 }, env, () => new Date(nowMs), []),
    ).toBeNull();
    expect(
      activityRelay.buildOpenRigPayload({ hookEvent: "PreInvocation", invocationNum: 0 }, env, () => new Date(nowMs), []),
    ).toMatchObject({ hookEvent: "PreInvocation", runtime: "antigravity" });

    expect(
      activityRelay.buildOpenRigPayload(
        { hookEvent: "Stop", fullyIdle: false, terminationReason: "tool_pending" },
        env,
        () => new Date(nowMs),
        [],
      ),
    ).toMatchObject({
      hookEvent: "Stop",
      fullyIdle: false,
      terminationReason: "tool_pending",
    });

    expect(
      activityRelay.buildOpenRigPayload(
        { hookEvent: "PreToolUse", toolCall: { name: "ask_question" } },
        env,
        () => new Date(nowMs),
        [],
      ),
    ).toMatchObject({
      hookEvent: "PreToolUse",
      subtype: "ask_question",
    });
  });

  it("normalizes PreInvocation, ask_question, Stop(fullyIdle), and PermissionPromptConfirmed/Cleared hooks", () => {
    expect(normalizeAntigravityHookInput({ seatRuntime: "antigravity", hookEvent: "PreInvocation", subtype: null })).toEqual({
      hookEvent: "UserPromptSubmit",
      subtype: null,
    });
    expect(hookEventState("Stop", "not_fully_idle", "antigravity")).toBe("running");

    // 1. PreInvocation -> UserPromptSubmit (running)
    const preInv = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PreInvocation",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(preInv.ok).toBe(true);
    if (preInv.ok) {
      expect(preInv.activity.state).toBe("running");
      expect(preInv.activity.rawEvent).toBe("UserPromptSubmit");
    }

    // 2. PreToolUse(ask_question) -> Notification(elicitation_dialog) (needs_input)
    nowMs += 1000;
    const preAsk = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PreToolUse",
      subtype: "ask_question",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(preAsk.ok).toBe(true);
    if (preAsk.ok) {
      expect(preAsk.activity.state).toBe("needs_input");
      expect(preAsk.activity.rawEvent).toBe("Notification");
      expect(preAsk.activity.rawSubtype).toBe("elicitation_dialog");
      expect(evidenceFromHookActivity({
        seatNodeId: nodeId,
        sessionName: "lead@demo",
        runtime: "antigravity",
        activity: preAsk.activity,
        seq: 2,
      })).toMatchObject({ needsInput: { count: 1, reason: "elicitation_dialog" } });
    }

    // 3. PostToolUse(ask_question) -> active(ask_question) (running)
    nowMs += 1000;
    const postAsk = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PostToolUse",
      subtype: "ask_question",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(postAsk.ok).toBe(true);
    if (postAsk.ok) {
      expect(postAsk.activity.state).toBe("running");
      expect(postAsk.activity.rawEvent).toBe("active");
    }

    // 4. Stop(fullyIdle: false) -> active(not_fully_idle) (stays running!)
    nowMs += 1000;
    const partialStop = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "Stop",
      fullyIdle: false,
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(partialStop.ok).toBe(true);
    if (partialStop.ok) {
      expect(partialStop.activity.state).toBe("running");
      expect(partialStop.activity.rawSubtype).toBe("not_fully_idle");
    }

    // 5. PermissionPromptConfirmed / PermissionPromptCleared
    nowMs += 1000;
    const permConfirmed = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PermissionPromptConfirmed",
      subtype: "tool_confirmation",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(permConfirmed.ok).toBe(true);
    if (permConfirmed.ok) {
      expect(permConfirmed.activity.state).toBe("needs_input");
      expect(permConfirmed.activity.reason).toBe("permission_prompt");
    }

    nowMs += 1000;
    const permCleared = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PermissionPromptCleared",
      subtype: "tool_confirmation",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(permCleared.ok).toBe(true);
    if (permCleared.ok) {
      const ev = evidenceFromHookActivity({
        seatNodeId: nodeId,
        sessionName: "lead@demo",
        runtime: "antigravity",
        activity: permCleared.activity,
        seq: 6,
      });
      expect(ev).toMatchObject({ needsInput: { count: 0, reason: null } });
      expect(ev?.activity).toBeUndefined();
    }

    // 6. Stop(fullyIdle: true) -> Stop (idle)
    nowMs += 1000;
    const finalStop = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "Stop",
      fullyIdle: true,
      terminationReason: "completed",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(finalStop.ok).toBe(true);
    if (finalStop.ok) {
      expect(finalStop.activity.state).toBe("idle");
      expect(finalStop.activity.rawEvent).toBe("Stop");
    }
  });

  it("handles Antigravity session_identity on /api/activity/hooks with generation & cross-runtime gates", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, store as never);
      c.set("activityHookToken" as never, HOOK_TOKEN as never);
      c.set("sessionRegistry" as never, registry as never);
      c.set("eventBus" as never, eventBus as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);

    // Valid Antigravity SessionStart identity persists antigravity_id.
    const okRes = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${HOOK_TOKEN}` },
      body: JSON.stringify({
        eventFamily: "session_identity",
        sessionName: "lead@demo",
        nodeId,
        runtime: "antigravity",
        generation: "gen-1",
        sessionId: CONV_ID,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, tokenPersisted: true, sessionId: CONV_ID });
    expect(registry.resumeTokenMatches(sessionId, "antigravity_id", CONV_ID)).toBe(true);

    // Cross-runtime Claude helper inside Antigravity seat is ignored.
    const helperRes = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${HOOK_TOKEN}` },
      body: JSON.stringify({
        eventFamily: "session_identity",
        sessionName: "lead@demo",
        nodeId,
        runtime: "antigravity",
        generation: "gen-1",
        sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        claudeHook: true,
        transcriptPathPresent: true,
        transcriptPath: "/tmp/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl",
      }),
    });
    expect(helperRes.status).toBe(200);
    expect(await helperRes.json()).toMatchObject({ tokenPersisted: false, code: "transcript_not_this_session" });

    // Earlier occupant generation is rejected with 409 generation_mismatch.
    registry.registerClaimedSession(nodeId, "lead@demo", "launch", "gen-2");
    const staleRes = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${HOOK_TOKEN}` },
      body: JSON.stringify({
        eventFamily: "session_identity",
        sessionName: "lead@demo",
        nodeId,
        runtime: "antigravity",
        generation: "gen-1",
        sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      }),
    });
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toMatchObject({ code: "generation_mismatch", tokenPersisted: false });
  });

  it("never maps authenticating/initializing/error to idle and gates self-report on PID + generation", () => {
    for (const state of ["authenticating", "initializing", "error"]) {
      const ev = readAntigravitySelfReportEvidence({
        sessionName: "lead@demo",
        seatNodeId: nodeId,
        process: { pid: 4242, startedAt: new Date(nowMs - 60_000).toISOString() },
        isAlive: () => true,
        currentGeneration: "gen-1",
        now: () => new Date(nowMs),
        readSidecar: () => ({
          ok: true,
          data: {
            source: ANTIGRAVITY_STATUSLINE_SOURCE,
            session_name: "lead@demo",
            occupant_generation: "gen-1",
            conversation_id: CONV_ID,
            agent_state: state,
            tool_confirmation_pending: false,
            sampled_at: new Date(nowMs - 500).toISOString(),
          },
        }),
      });
      expect(ev?.activity).toBe("unknown");
    }

    // Dead PID fails closed to null.
    expect(
      readAntigravitySelfReportEvidence({
        sessionName: "lead@demo",
        seatNodeId: nodeId,
        process: { pid: 99999, startedAt: new Date(nowMs - 60_000).toISOString() },
        isAlive: () => false,
        currentGeneration: "gen-1",
        now: () => new Date(nowMs),
        readSidecar: () => ({
          ok: true,
          data: {
            source: ANTIGRAVITY_STATUSLINE_SOURCE,
            session_name: "lead@demo",
            occupant_generation: "gen-1",
            agent_state: "idle",
            tool_confirmation_pending: false,
            sampled_at: new Date(nowMs - 500).toISOString(),
          },
        }),
      }),
    ).toBeNull();

    // Foreign occupant_generation fails closed to null.
    expect(
      readAntigravitySelfReportEvidence({
        sessionName: "lead@demo",
        seatNodeId: nodeId,
        process: { pid: 4242, startedAt: new Date(nowMs - 60_000).toISOString() },
        isAlive: () => true,
        currentGeneration: "gen-1",
        now: () => new Date(nowMs),
        readSidecar: () => ({
          ok: true,
          data: {
            source: ANTIGRAVITY_STATUSLINE_SOURCE,
            session_name: "lead@demo",
            occupant_generation: "gen-old",
            agent_state: "idle",
            tool_confirmation_pending: false,
            sampled_at: new Date(nowMs - 500).toISOString(),
          },
        }),
      }),
    ).toBeNull();
  });

  it("reconciles stale needs_input after a dropped PermissionPromptCleared edge without clearing AskQuestion elicitation_dialog", async () => {
    let sidecarData: Record<string, unknown> = {
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      session_name: "lead@demo",
      occupant_generation: "gen-1",
      conversation_id: CONV_ID,
      agent_state: "working",
      tool_confirmation_pending: true,
      sampled_at: new Date(nowMs).toISOString(),
    };

    const oracle: SeatActivityService = new SeatActivityService({
      tmux: {
        readPaneLastActivity: vi.fn(async () => Math.floor((nowMs - 10_000) / 1000)),
      },
      defaultWindowSeconds: 3,
      now: () => new Date(nowMs),
      selfReportReader: (sessionName, seatNodeId) =>
        readAntigravitySelfReportEvidence({
          sessionName,
          seatNodeId,
          process: { pid: 4242, startedAt: new Date(nowMs - 60_000).toISOString() },
          isAlive: () => true,
          currentGeneration: "gen-1",
          activityStore: store,
          publishHookEdge: publishTo(() => oracle),
          now: () => new Date(nowMs),
          readSidecar: () => ({ ok: true, data: sidecarData }),
        }),
    });

    oracle.declareRungInventory(
      { seatNodeId: nodeId, sessionName: "lead@demo" },
      ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY,
    );

    // Rising edge: PermissionPromptConfirmed recorded in both store and oracle.
    const confirmed = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PermissionPromptConfirmed",
      subtype: "tool_confirmation",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      oracle.reportEvidence(
        evidenceFromHookActivity({
          seatNodeId: nodeId,
          sessionName: "lead@demo",
          runtime: "antigravity",
          activity: confirmed.activity,
          seq: 1,
        })!,
      );
    }
    expect(oracle.getSeatState(nodeId)?.needsInput).toEqual({ count: 1, reason: "permission_prompt" });
    expect(latestHookWaitsOnPerson(store.getLatestForNode({ nodeId }), "antigravity")).toBe(true);

    // Dropped PermissionPromptCleared: operator approved in pane, relay timed out,
    // sidecar advances at T+5s with tool_confirmation_pending: false.
    nowMs += 5_000;
    sidecarData = {
      ...sidecarData,
      agent_state: "working",
      tool_confirmation_pending: false,
      sampled_at: new Date(nowMs).toISOString(),
    };
    await oracle.pollSeat("lead@demo");

    // Both oracle and AgentActivityStore must immediately clear stale needs_input!
    expect(oracle.getSeatState(nodeId)?.needsInput).toEqual({ count: 0, reason: null });
    expect(oracle.getSeatState(nodeId)?.activity).toBe("working");
    const latestHook = store.getLatestForNode({ nodeId });
    expect(latestHook?.rawEvent).toBe("PermissionPromptCleared");
    expect(latestHook?.rawSubtype).toBe("statusline_reconciled");
    expect(latestHookWaitsOnPerson(latestHook, "antigravity")).toBe(false);

    // AskQuestion blind spot: PreToolUse(ask_question) -> elicitation_dialog MUST NOT be cleared
    // by a newer statusLine sidecar reporting tool_confirmation_pending: false!
    nowMs += 2_000;
    const askHook = store.recordHookEvent({
      runtime: "antigravity",
      sessionName: "lead@demo",
      nodeId,
      generation: "gen-1",
      hookEvent: "PreToolUse",
      subtype: "ask_question",
      occurredAt: new Date(nowMs).toISOString(),
    });
    expect(askHook.ok).toBe(true);
    if (askHook.ok) {
      oracle.reportEvidence(
        evidenceFromHookActivity({
          seatNodeId: nodeId,
          sessionName: "lead@demo",
          runtime: "antigravity",
          activity: askHook.activity,
          seq: 2,
        })!,
      );
    }
    nowMs += 3_000;
    sidecarData = {
      ...sidecarData,
      agent_state: "tool_use",
      tool_confirmation_pending: false,
      sampled_at: new Date(nowMs).toISOString(),
    };
    await oracle.pollSeat("lead@demo");

    expect(shouldSupersedeAntigravityPermissionPrompt("antigravity", {
      seatNodeId: nodeId,
      sessionName: "lead@demo",
      rung: "lifecycle-hooks",
      sourceId: "antigravity:hooks",
      seq: 2,
      observedAt: new Date(nowMs - 3_000).toISOString(),
      needsInput: { count: 1, reason: "elicitation_dialog" },
    }, {
      seatNodeId: nodeId,
      sessionName: "lead@demo",
      rung: "self-report",
      sourceId: ANTIGRAVITY_SELF_REPORT_SOURCE,
      seq: nowMs,
      observedAt: new Date(nowMs).toISOString(),
      needsInput: { count: 0, reason: null },
    })).toBe(false);
    expect(oracle.getSeatState(nodeId)?.needsInput).toEqual({ count: 1, reason: "elicitation_dialog" });
    expect(latestHookWaitsOnPerson(store.getLatestForNode({ nodeId }), "antigravity")).toBe(true);
  });

  it("keeps window-sampling positive-only so quiet panes never falsely flip idle or degrade lifecycle-hooks (#824)", async () => {
    const healthEvents: Array<{ from: string; to: string }> = [];
    const oracle = new SeatActivityService({
      tmux: {
        // Quiet pane: last tmux activity 30 seconds ago.
        readPaneLastActivity: vi.fn(async () => Math.floor((nowMs - 30_000) / 1000)),
      },
      defaultWindowSeconds: 3,
      now: () => new Date(nowMs),
    });
    oracle.onRungHealth((ev) => healthEvents.push({ from: ev.from, to: ev.to }));
    oracle.declareRungInventory(
      { seatNodeId: nodeId, sessionName: "lead@demo" },
      ANTIGRAVITY_ACTIVITY_RUNG_INVENTORY,
    );

    // Turn started via hook; no self-report available yet.
    oracle.reportEvidence({
      seatNodeId: nodeId,
      sessionName: "lead@demo",
      rung: "lifecycle-hooks",
      sourceId: "antigravity:hooks",
      seq: 1,
      observedAt: new Date(nowMs).toISOString(),
      activity: "working",
      needsInput: { count: 0, reason: null },
    });

    await oracle.pollSeat("lead@demo");
    expect(oracle.getSeatState(nodeId)?.activity).toBe("working");

    // Advance past CROSS_RUNG_CONTRADICTION_WINDOW_MS while pane stays quiet.
    nowMs += CROSS_RUNG_CONTRADICTION_WINDOW_MS + 1_000;
    await oracle.pollSeat("lead@demo");
    expect(healthEvents).toHaveLength(0);
    expect(oracle.getSeatState(nodeId)?.rungs.find((r) => r.rung === "lifecycle-hooks")?.trust).toBe("authoritative");
    // Quiet positive-only window sampling must NEVER report idle-at-prompt.
    expect(oracle.getSeatState(nodeId)?.activity).not.toBe("idle-at-prompt");
  });

  it("classifies agy pane runtime matches and cross-runtime contradictions", () => {
    expect(classifyPaneRuntimeMatch("agy", "antigravity")).toBe("match");
    expect(classifyPaneRuntimeMatch("zsh", "antigravity")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "antigravity")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("codex", "antigravity")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("agy", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("agy", "codex")).toBe("mismatch");
  });
});
