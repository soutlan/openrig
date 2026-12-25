import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import {
  annotateAntigravityInputBox,
  antigravityPromptAllowsEsc,
  classifyAntigravityPaneActivity,
  detectAntigravityPromptCard,
  inspectAntigravityComposerInput,
  verifyAntigravityForegroundProcess,
} from "../src/adapters/antigravity-pane-classifier.js";
import {
  annotateInputBox,
  classifyPaneActivity,
  inspectComposerInput,
  SessionTransport,
} from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const EMPTY_AGY_SCREEN = [
  "Assistant: All checks passed.",
  "────────────────────────────────────────────────────────",
  "> Ask anything...",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 12% · shift+tab mode",
].join("\n");

const DRAFT_AGY_SCREEN = [
  "Assistant: All checks passed.",
  "────────────────────────────────────────────────────────",
  "> refactor the cache layer before merging",
  "────────────────────────────────────────────────────────",
  "accept-edits · gemini-4-neon-high · ctx 12% · shift+tab mode",
].join("\n");

describe("Antigravity pane classifier, prompt cards, composer draft guard, and process verification", () => {
  it("recognizes all live agy approval, question, trust, and login cards and enforces Esc safety", () => {
    const commandCard = [
      "╭──────────────────────────────────────────────╮",
      "│ Command                                      │",
      "│ Requesting permission for:                   │",
      "│   npm test                                   │",
      "│ 1. Allow once                                │",
      "│ 2. Allow for this session                    │",
      "│ 3. Always allow                              │",
      "│ 4. Deny                                      │",
      "│ ↑/↓ Navigate · tab Amend                     │",
      "╰──────────────────────────────────────────────╯",
    ].join("\n");
    const cmdDetected = detectAntigravityPromptCard(commandCard);
    expect(cmdDetected).toMatchObject({ kind: "command_approval", reason: "permission_prompt", allowsEscDismiss: false });
    expect(classifyPaneActivity(commandCard, { runtime: "antigravity" })).toMatchObject({
      state: "attention",
      reason: "permission_prompt",
    });

    const fileEditCard = [
      "Accept this file edit?",
      "1. Yes",
      "2. Always allow edits in this session",
      "3. No",
      "↑/↓ Navigate · tab Amend",
    ].join("\n");
    expect(antigravityPromptAllowsEsc("file_edit_approval")).toBe(false);
    expect(detectAntigravityPromptCard(fileEditCard)).toMatchObject({
      kind: "file_edit_approval",
      reason: "permission_prompt",
      allowsEscDismiss: false,
    });
    expect(classifyPaneActivity(fileEditCard, { runtime: "antigravity" })).toMatchObject({
      state: "attention",
      reason: "permission_prompt",
    });

    const fileCreateCard = [
      "Allow creation of this file?",
      "  src/new-module.ts",
      "1. Yes",
      "2. No",
      "↑/↓ Navigate · tab Amend",
    ].join("\n");
    expect(detectAntigravityPromptCard(fileCreateCard)).toMatchObject({
      kind: "file_create_approval",
      reason: "permission_prompt",
      allowsEscDismiss: false,
    });

    const questionCard = [
      "Question 1/2: Which migration strategy should we use?",
      "1. Zero-downtime dual write",
      "2. Maintenance window",
      "↑/↓ Navigate · enter Select · esc Skip",
    ].join("\n");
    expect(antigravityPromptAllowsEsc("ask_question")).toBe(true);
    expect(detectAntigravityPromptCard(questionCard)).toMatchObject({
      kind: "ask_question",
      reason: "selection_prompt",
      allowsEscDismiss: true,
    });
    expect(classifyPaneActivity(questionCard, { runtime: "antigravity" })).toMatchObject({
      state: "attention",
      reason: "selection_prompt",
    });

    const trustCard = [
      "Do you trust the contents of this project?",
      "  /workspace/project",
      "1. Yes, I trust this folder",
      "2. No, exit",
    ].join("\n");
    expect(detectAntigravityPromptCard(trustCard)).toMatchObject({
      kind: "workspace_trust",
      reason: "hook_trust_gate",
      allowsEscDismiss: false,
    });
    expect(classifyPaneActivity(trustCard, { runtime: "antigravity" })).toMatchObject({
      state: "attention",
      reason: "hook_trust_gate",
    });
  });

  it("ignores quoted card text appearing in scrollback above a complete empty agy composer", () => {
    const quotedAboveEmpty = [
      "Earlier output mentioned: Accept this file edit?",
      "1. Yes  2. No",
      "Done explaining the prompt.",
      "────────────────────────────────────────────────────────",
      "> Ask anything...",
      "────────────────────────────────────────────────────────",
      "accept-edits · gemini-4-neon-high · ctx 14% · shift+tab mode",
    ].join("\n");
    expect(detectAntigravityPromptCard(quotedAboveEmpty)).toBeNull();
    expect(classifyPaneActivity(quotedAboveEmpty, { runtime: "antigravity" })).toMatchObject({
      state: "agent_idle",
      reason: "empty_composer",
    });
  });

  it("detects unsent composer drafts, active turns, idle composers, and fails closed on unrecognized screens", () => {
    expect(classifyAntigravityPaneActivity(EMPTY_AGY_SCREEN)).toMatchObject({
      state: "agent_idle",
      reason: "empty_composer",
    });
    expect(classifyAntigravityPaneActivity(DRAFT_AGY_SCREEN)).toMatchObject({
      state: "attention",
      reason: "prompt_draft",
    });

    const workingScreen = [
      "⠋ Thinking... (12s) · esc to cancel",
      "────────────────────────────────────────────────────────",
      "> Ask anything...",
      "────────────────────────────────────────────────────────",
      "accept-edits · gemini-4-neon-high · ctx 18% · shift+tab mode",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(workingScreen)).toMatchObject({
      state: "agent_active",
      reason: "active_turn_indicator",
    });

    // Unrecognized bare shell never reads idle.
    expect(classifyAntigravityPaneActivity("user@host ~/repo $ ")).toMatchObject({
      state: "unknown",
      reason: "unrecognized_screen",
    });
  });

  it("inspects composer input and annotates input box accurately for empty, placeholder, draft, and unreadable screens", () => {
    // Empty composer with cursor at start (x=2, y=2).
    const emptySnap = {
      screen: [
        "Assistant: Ready.",
        "────────────────────────────────────────",
        "> ",
        "────────────────────────────────────────",
        "accept-edits · gemini-4-neon-high · ctx 5%",
      ].join("\n"),
      cursor: { x: 2, y: 2, width: 80, height: 24 },
      inMode: false,
    };
    expect(inspectComposerInput(emptySnap, "antigravity")).toMatchObject({ state: "empty" });
    expect(annotateInputBox(emptySnap.screen, emptySnap.cursor, "antigravity")).toMatchObject({
      status: "empty",
      confidence: "high",
    });

    // Faint placeholder with cursor at start -> empty / likely-suggestion.
    const faintPlaceholderScreen = [
      "Assistant: Ready.",
      "────────────────────────────────────────",
      "> \x1b[2mAsk anything...\x1b[0m",
      "────────────────────────────────────────",
      "accept-edits · gemini-4-neon-high · ctx 5%",
    ].join("\n");
    expect(
      inspectAntigravityComposerInput({
        screen: faintPlaceholderScreen,
        cursor: { x: 2, y: 2, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({ state: "empty", suggestionRows: ["Ask anything..."] });
    expect(
      annotateAntigravityInputBox(faintPlaceholderScreen, { x: 2, y: 2, width: 80, height: 24 }),
    ).toMatchObject({ status: "likely-suggestion", confidence: "high" });

    // Typed draft -> state: "text" / status: "typed".
    const draftSnap = {
      screen: DRAFT_AGY_SCREEN,
      cursor: { x: 43, y: 2, width: 80, height: 24 },
      inMode: false,
    };
    expect(inspectComposerInput(draftSnap, "antigravity")).toMatchObject({
      state: "text",
      rows: ["refactor the cache layer before merging"],
    });
    expect(annotateInputBox(draftSnap.screen, draftSnap.cursor, "antigravity")).toMatchObject({
      status: "typed",
    });

    // Unrecognized screen -> unknown (causes override_input_unknown).
    const unknownSnap = {
      screen: "random terminal output without composer",
      cursor: { x: 0, y: 0, width: 80, height: 24 },
      inMode: false,
    };
    expect(inspectComposerInput(unknownSnap, "antigravity")).toMatchObject({
      state: "unknown",
      unknownReason: "unrecognized_composer",
    });
  });

  it("verifies live foreground agy process lineage and rejects bare shells or zombies", async () => {
    const ok = await verifyAntigravityForegroundProcess({
      target: "%1",
      tmux: {
        getPanePid: async () => 1000,
        getPaneCommand: async () => "agy",
      },
      listProcesses: async () => [
        { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, command: "-zsh", executableName: "zsh", state: "S" },
        { pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, command: "agy --no-server --agent seat-a", executableName: "agy", state: "S", startedAt: "2026-12-25T10:00:00Z" },
      ],
    });
    expect(ok).toMatchObject({ ok: true, panePid: 1000, process: { pid: 1001 } });

    const shellOnly = await verifyAntigravityForegroundProcess({
      target: "%1",
      tmux: {
        getPanePid: async () => 1000,
        getPaneCommand: async () => "zsh",
      },
      listProcesses: async () => [{ pid: 1000, ppid: 1, pgid: 1000, tpgid: 1000, command: "-zsh", executableName: "zsh" }],
    });
    expect(shellOnly).toMatchObject({ ok: false, reason: "shell_foreground" });

    const zombie = await verifyAntigravityForegroundProcess({
      target: "%1",
      tmux: {
        getPanePid: async () => 1000,
        getPaneCommand: async () => "node",
      },
      listProcesses: async () => [
        { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1002, command: "-zsh", executableName: "zsh" },
        { pid: 1002, ppid: 1000, pgid: 1002, tpgid: 1002, command: "agy --no-server", executableName: "agy", state: "Z" },
      ],
    });
    expect(zombie).toMatchObject({ ok: false, reason: "no_agy_process" });
  });

  describe("SessionTransport overrideBeforePaste fail-closed draft guard for Antigravity", () => {
    let db: Database.Database;
    let rigRepo: RigRepository;
    let registry: SessionRegistry;
    let eventBus: EventBus;
    let nodeId: string;

    beforeEach(() => {
      db = createAllMigrationsTestDb();
      rigRepo = new RigRepository(db);
      registry = new SessionRegistry(db);
      eventBus = new EventBus(db);
      const rig = rigRepo.createRig("demo");
      const node = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: "/tmp" });
      nodeId = node.id;
      registry.registerClaimedSession(nodeId, "lead@demo", "launch", "gen-1");
      registry.updateBinding(nodeId, { tmuxSession: "lead@demo", tmuxWindow: "0", tmuxPane: "%1" });
    });

    afterEach(() => {
      db.close();
    });

    it("refuses dangerouslyInteract with override_input_present on typed draft and override_input_unknown on unreadable composer", async () => {
      const sendText = vi.fn(async () => ({ ok: true as const }));
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      let snapshotScreen = DRAFT_AGY_SCREEN;
      let snapshotCursor = { x: 43, y: 2, width: 80, height: 24 };

      const deliveryGuard = new SeatDeliveryGuard(db, (target) =>
        target === "lead@demo" || target === nodeId
          ? { nodeId, session: "lead@demo", pane: "%1", generation: "gen-1" }
          : null,
      );

      const tmuxAdapter = {
        deliveryGuard,
        hasSession: vi.fn(async () => true),
        probeSession: vi.fn(async () => ({ state: "present" as const })),
        listSessions: vi.fn(async () => [{ name: "lead@demo", windows: 1, attached: false, created: "0" }]),
        listPanes: vi.fn(async () => [{ id: "%1", active: true, width: 80, height: 24, command: "agy", pid: 1000 }]),
        getPanePid: vi.fn(async () => 1000),
        getPaneCommand: vi.fn(async () => "agy"),
        isPaneInMode: vi.fn(async () => false),
        capturePaneContent: vi.fn(async () => EMPTY_AGY_SCREEN),
        captureComposerSnapshot: vi.fn(async () => ({
          screen: snapshotScreen,
          cursor: snapshotCursor,
          inMode: false,
        })),
        sendText: vi.fn(async (_target: string, _text: string, _beforeWrite?: () => void, opts?: { beforePaste?: () => Promise<void> | void }) => {
          await opts?.beforePaste?.();
          return sendText();
        }),
        sendKeys,
      };

      const transport = new SessionTransport({
        db,
        rigRepo,
        sessionRegistry: registry,
        tmuxAdapter: tmuxAdapter as never,
        eventBus,
        listProcesses: async () => [
          { pid: 1000, ppid: 1, pgid: 1000, tpgid: 1001, command: "-zsh", executableName: "zsh", state: "S" },
          { pid: 1001, ppid: 1000, pgid: 1001, tpgid: 1001, command: "agy --no-server", executableName: "agy", state: "S", startedAt: "2026-12-25T10:00:00Z" },
        ],
      });

      // 1. Typed draft blocks Steer with override_input_present and types nothing.
      const presentRes = await transport.send("lead@demo", "steer message", {
        dangerouslyInteract: true,
        reason: "steer",
      });
      expect(presentRes.ok).toBe(false);
      expect(presentRes.reason).toBe("override_input_present");
      expect(sendText).not.toHaveBeenCalled();

      // 2. Unreadable composer fails closed with override_input_unknown and types nothing.
      snapshotScreen = "unrecognized screen with no composer";
      snapshotCursor = { x: 0, y: 0, width: 80, height: 24 };
      const unknownRes = await transport.send("lead@demo", "steer message", {
        dangerouslyInteract: true,
        reason: "steer",
      });
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.reason).toBe("override_input_unknown");
      expect(sendText).not.toHaveBeenCalled();
    });
  });
});
