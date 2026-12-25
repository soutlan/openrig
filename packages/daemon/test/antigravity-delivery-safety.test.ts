import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { inspectAntigravityOverrideTarget } from "../src/adapters/antigravity-pane-classifier.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AGY_DRAFT_SCREEN, AGY_FILE_EDIT_CARD, AGY_IDLE_SCREEN, AGY_QUESTION_CARD, agyPane, agyScreen } from "./helpers/antigravity-seat.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@demo";
const STEER = { dangerouslyInteract: true, reason: "steer" } as const;

describe("Antigravity delivery never types into a draft or a card", () => {
  let db: Database.Database;
  let store: AgentActivityStore;
  let nodeId: string;
  let screen: string | null;
  let atPaste: string | undefined;
  let pasted: string[];
  let keys: string[][];
  let transport: SessionTransport;
  let deliverDrafts: boolean;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    const rigRepo = new RigRepository(db);
    const registry = new SessionRegistry(db);
    const eventBus = new EventBus(db);
    store = new AgentActivityStore({ db, eventBus,
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, g) => registry.isOccupantGenerationRegistered(id, g),
      isOccupantContinuedByAdoption: (id, g) => registry.isOccupantContinuedByAdoption(id, g) });
    const rig = rigRepo.createRig("demo");
    nodeId = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: "/tmp" }).id;
    registry.registerClaimedSession(nodeId, SEAT, "launch", "gen-1");
    registry.updateBinding(nodeId, { tmuxSession: SEAT, tmuxWindow: "0", tmuxPane: "%1" });
    screen = AGY_IDLE_SCREEN;
    atPaste = undefined;
    pasted = [];
    keys = [];
    deliverDrafts = false;
    const target = { nodeId, session: SEAT, pane: "%1", occupant: "gen-1" };
    transport = new SessionTransport({
      db, rigRepo, sessionRegistry: registry, eventBus, agentActivityStore: store,
      sleep: async () => {},
      waitForIdlePollMs: 5,
      deliverOverDraft: () => deliverDrafts,
      listProcesses: async () => agyPane("2026-12-25T10:00:00.000Z"),
      tmuxAdapter: {
        deliveryGuard: new SeatDeliveryGuard(db, (name) => name === SEAT || name === nodeId ? target : null),
        hasSession: async () => true,
        probeSession: async () => ({ state: "present" }),
        listSessions: async () => [{ name: SEAT, windows: 1, attached: false, created: "0" }],
        listPanes: async () => [{ id: "%1", active: true, width: 80, height: 24, command: "agy", pid: 1000 }],
        getPanePid: async () => 1000,
        getPaneCommand: async () => "agy",
        isPaneInMode: async () => false,
        getPaneCursorPosition: async () => ({ x: 2, y: 2, width: 80, height: 24 }),
        capturePaneContent: async () => { if (screen === null) throw new Error("capture failed"); return screen; },
        capturePaneScreen: async () => screen,
        captureComposerSnapshot: async () => {
          const shown = atPaste ?? screen;
          return shown === null ? null : { screen: shown, cursor: { x: 2, y: Math.min(2, shown.split("\n").length - 1), width: 80, height: 24 }, inMode: false };
        },
        sendText: async (_t: string, text: string, _before?: () => void, opts?: { beforePaste?: () => Promise<void> }) => {
          await opts?.beforePaste?.();
          pasted.push(text);
          return { ok: true };
        },
        sendKeys: async (_t: string, sent: string[]) => { keys.push(sent); return { ok: true }; },
      } as never,
    } as never);
  });

  afterEach(() => { db.close(); });

  const hook = (hookEvent: string, extra: Record<string, unknown> = {}) => {
    const recorded = store.recordHookEvent({ runtime: "antigravity", nodeId, sessionName: SEAT, generation: "gen-1", hookEvent,
      occurredAt: new Date().toISOString(), ...extra });
    expect(recorded.ok).toBe(true);
  };
  const untouched = () => { expect(pasted).toEqual([]); expect(keys).toEqual([]); };

  describe("P1-2: a deliberate override", () => {
    it("refuses override_input_present on a draft that readiness already shows, with no hook and with a fresh one", async () => {
      screen = AGY_DRAFT_SCREEN;
      expect(await transport.send(SEAT, "stop and rebase", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      hook("Stop", { fullyIdle: true });
      expect(await transport.send(SEAT, "stop and rebase", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      hook("PreInvocation");
      expect(await transport.send(SEAT, "stop and rebase", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      untouched();
    });

    it("still answers a native menu, and refuses once that menu has given way to a draft or can't be read", async () => {
      screen = AGY_QUESTION_CARD;
      expect(await transport.send(SEAT, "1", STEER)).toMatchObject({ ok: true });
      expect(pasted).toEqual(["1"]);
      const audits = db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all();
      expect(audits).toHaveLength(1);

      pasted = []; keys = [];
      atPaste = AGY_DRAFT_SCREEN;
      expect(await transport.send(SEAT, "1", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      atPaste = "an unrecognized screen";
      expect(await transport.send(SEAT, "1", STEER)).toMatchObject({ ok: false, reason: "override_input_unknown" });
      untouched();
    });

    it("reads a card quoted above a draft as the draft it would type into", async () => {
      const quoted = agyScreen("half a thought", ["The prompt said:", "Accept this file edit?", "1. Yes", "2. No"].join("\n"));
      expect(inspectAntigravityOverrideTarget({ screen: quoted, cursor: { x: 4, y: 5, width: 80, height: 24 }, inMode: false }))
        .toMatchObject({ target: "composer", input: { state: "text", rows: ["half a thought"] } });
      screen = quoted;
      expect(await transport.send(SEAT, "1", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      untouched();
    });
  });

  describe("P1-3: an automated send after a fresh Stop hook", () => {
    it.each([
      ["file edit approval", AGY_FILE_EDIT_CARD, "permission_prompt"],
      ["question", AGY_QUESTION_CARD, "selection_prompt"],
      ["workspace trust", "Do you trust the contents of this project?\n1. Yes, I trust this folder\n2. No", "hook_trust_gate"],
      ["draft", AGY_DRAFT_SCREEN, "prompt_draft"],
    ])("refuses at a visible %s, idle-gated or not", async (_name, shown, reason) => {
      hook("Stop", { fullyIdle: true });
      screen = shown;
      expect(await transport.send(SEAT, "queue wake", { waitForIdleMs: 20 })).toMatchObject({ ok: false, sent: false, activity: { state: "needs_input", reason } });
      hook("Stop", { fullyIdle: true });
      expect(await transport.send(SEAT, "queue wake")).toMatchObject({ ok: false, reason: "target_needs_input", activity: { reason } });
      untouched();
    });

    it("doesn't let the idle hook vouch for a pane that couldn't be captured", async () => {
      hook("Stop", { fullyIdle: true });
      screen = null;
      expect(await transport.send(SEAT, "queue wake", { waitForIdleMs: 20 })).toMatchObject({ ok: false, sent: false });
      untouched();
    });

    it("still delivers to an empty composer", async () => {
      hook("Stop", { fullyIdle: true });
      expect(await transport.send(SEAT, "queue wake", { waitForIdleMs: 200 })).toMatchObject({ ok: true });
      expect(pasted).toEqual(["queue wake"]);
      expect(keys).toEqual([["Enter"]]);
    });
  });
});
