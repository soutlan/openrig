import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { classifyAntigravityPaneActivity, inspectAntigravityOverrideTarget } from "../src/adapters/antigravity-pane-classifier.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { confirmedUnwrittenRetry } from "../src/domain/draft-aware-delivery.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AGY_DRAFT_SCREEN, AGY_FILE_EDIT_CARD, AGY_IDLE_SCREEN, AGY_QUESTION_CARD, agyPane, agyQuotedCardDraft, agyScreen } from "./helpers/antigravity-seat.js";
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
  let processes: () => Promise<NativeProcessRow[]> | NativeProcessRow[];
  let panePid: number | null;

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
    panePid = 1000;
    processes = () => agyPane("2026-12-25T10:00:00.000Z");
    const target = { nodeId, session: SEAT, pane: "%1", occupant: "gen-1" };
    transport = new SessionTransport({
      db, rigRepo, sessionRegistry: registry, eventBus, agentActivityStore: store,
      sleep: async () => {},
      waitForIdlePollMs: 5,
      deliverOverDraft: () => deliverDrafts,
      listProcesses: async () => processes(),
      tmuxAdapter: {
        deliveryGuard: new SeatDeliveryGuard(db, (name) => name === SEAT || name === nodeId ? target : null),
        hasSession: async () => true,
        probeSession: async () => ({ state: "present" }),
        listSessions: async () => [{ name: SEAT, windows: 1, attached: false, created: "0" }],
        listPanes: async () => [{ id: "%1", active: true, width: 80, height: 24, command: "agy", pid: 1000 }],
        getPanePid: async () => panePid,
        getPaneCommand: async () => "agy",
        isPaneInMode: async () => false,
        getPaneCursorPosition: async () => ({ x: 2, y: 2, width: 80, height: 24 }),
        capturePaneContent: async () => { if (screen === null) throw new Error("capture failed"); return screen; },
        capturePaneScreen: async () => screen,
        captureComposerSnapshot: async () => {
          const shown = atPaste ?? screen;
          return shown === null ? null : { screen: shown, cursor: { x: 2, y: Math.min(2, shown.split("\n").length - 1), width: 80, height: 40 }, inMode: false };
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

  describe("P1-2: a draft that quotes an approval card in its own body", () => {
    const COMMAND_CARD = ["Command", "Requesting permission for:", "  npm test", "1. Allow once", "2. Deny", "↑/↓ Navigate · tab Amend"].join("\n");
    const RULED_CARD = ["─────────────", AGY_FILE_EDIT_CARD, "─────────────"].join("\n");
    const LONG_CARD = [...Array.from({ length: 18 }, (_, i) => `context line ${i}`), AGY_FILE_EDIT_CARD].join("\n");
    it.each([
      ["file edit", agyQuotedCardDraft(AGY_FILE_EDIT_CARD)],
      ["command", agyQuotedCardDraft(COMMAND_CARD)],
      ["question", agyQuotedCardDraft(AGY_QUESTION_CARD)],
      ["ruled", agyQuotedCardDraft(RULED_CARD)],
      ["long", agyQuotedCardDraft(LONG_CARD)],
      ["unindented", agyScreen(`why this?\n${AGY_FILE_EDIT_CARD}`)],
    ])("is a draft, so an override refuses (%s)", async (_name, shown) => {
      expect(classifyAntigravityPaneActivity(shown)).toMatchObject({ state: "attention", reason: "prompt_draft" });
      const lastRow = shown.split("\n").length - 3;
      for (const y of [2, lastRow]) {
        const composerSnapshot = { screen: shown, cursor: { x: 6, y, width: 80, height: 40 }, inMode: false };
        expect(classifyAntigravityPaneActivity(shown, { composerSnapshot })).toMatchObject({ state: "attention", reason: "prompt_draft" });
        expect(inspectAntigravityOverrideTarget(composerSnapshot)).toMatchObject({ target: "composer", input: { state: "text" } });
      }
      screen = shown;
      expect(await transport.send(SEAT, "1", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      hook("Stop", { fullyIdle: true });
      expect(await transport.send(SEAT, "1", STEER)).toMatchObject({ ok: false, reason: "override_input_present" });
      expect(await transport.send(SEAT, "queue wake")).toMatchObject({ ok: false, reason: "target_needs_input" });
      untouched();
    });

    it("types nothing where the screen can't tell a draft from a menu", () => {
      const at = (shown: string, y: number) => inspectAntigravityOverrideTarget({ screen: shown, cursor: { x: 2, y, width: 80, height: 24 }, inMode: false });
      const unknown = { target: "composer", input: { state: "unknown" } };
      expect(at(agyQuotedCardDraft(AGY_FILE_EDIT_CARD), 0)).toMatchObject(unknown);
      expect(at(`> why this?\n${AGY_FILE_EDIT_CARD}\naccept-edits · ctx 8%`, 3)).toMatchObject(unknown);
    });

    it("still reads a live card between rules as a menu", () => {
      const rule = "─".repeat(40);
      const live = ["> an earlier message", "", rule, AGY_FILE_EDIT_CARD, rule, "accept-edits · ctx 8%"].join("\n");
      expect(classifyAntigravityPaneActivity(live)).toMatchObject({ state: "attention", reason: "permission_prompt" });
      expect(inspectAntigravityOverrideTarget({ screen: live, cursor: { x: 0, y: 4, width: 80, height: 24 }, inMode: false })).toMatchObject({ target: "menu" });
    });
  });

  describe("P1-4: the process that would read the input", () => {
    it.each([
      ["suspended", () => agyPane("2026-12-25T10:00:00.000Z", { state: "T" })],
      ["in an unknown run state", () => agyPane("2026-12-25T10:00:00.000Z", { state: "?" })],
      ["in the background", () => agyPane("2026-12-25T10:00:00.000Z", { foreground: false })],
      ["unlisted", () => []],
    ])("refuses an agy that is %s though tmux names agy as the foreground command", async (_name, rows) => {
      hook("Stop", { fullyIdle: true });
      processes = rows;
      for (const opts of [undefined, { waitForIdleMs: 20 }, STEER]) {
        expect(await transport.send(SEAT, "queue wake", opts)).toMatchObject({ ok: false, sent: false, reason: "target_runtime_unverified" });
      }
      untouched();
    });

    it.each([
      ["process_table_unavailable", () => { processes = () => Promise.reject(new Error("ps timed out")); }],
      ["pane_pid_unavailable", () => { panePid = null; }],
      ...(process.platform !== "win32"
        ? [["agy_state_unreadable", () => {
            // Unpopulated states on impossible POSIX PIDs (> Linux PID_MAX_LIMIT 4194304 and macOS PID_MAX 99999)
            // deterministically cause fallback `ps` to return no state row -> agy_state_unreadable.
            panePid = 2_147_483_646;
            processes = () => agyPane("2026-12-25T10:00:00.000Z", { shellPid: 2_147_483_646, agyPid: 2_147_483_647, state: null });
          }] as const]
        : []),
    ])("classifies transient %s probe failures as target_runtime_probe_unavailable (retryable, not 'behind a wrapper')", async (probeReason, setup) => {
      hook("Stop", { fullyIdle: true });
      setup();
      for (const opts of [undefined, { waitForIdleMs: 20 }, STEER]) {
        const result = await transport.send(SEAT, "queue wake", opts);
        expect(result).toMatchObject({
          ok: false,
          sent: false,
          inputPhase: "not_reached",
          reason: "target_runtime_probe_unavailable",
        });
        expect(result.error).toContain(probeReason);
        expect(result.error).not.toContain("behind a wrapper");
        expect(result.error).not.toContain("exited to its shell");
        expect(confirmedUnwrittenRetry(result)).toBe(true);
      }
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

    it.each([
      ["no hook", null],
      ["an idle hook", "Stop"],
      ["a running hook", "PreInvocation"],
    ])("types nothing into a pane that couldn't be captured, idle-gated or not, whatever %s says", async (_name, event) => {
      if (event) hook(event, { fullyIdle: true });
      for (const unread of [null, "\n\n"]) {
        screen = unread;
        for (const opts of [undefined, { verify: true }, { force: true }, { waitForIdleMs: 20 }]) {
          expect(await transport.send(SEAT, "queue wake", opts)).toMatchObject({ ok: false, sent: false, reason: "target_activity_unknown" });
        }
      }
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
