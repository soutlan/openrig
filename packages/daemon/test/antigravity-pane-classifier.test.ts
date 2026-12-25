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

  // Live agy 1.6.4 E2E regression (ticket 015): real TUI frames use `? for shortcuts` / `/agents` /
  // `esc to cancel` footers, bare `>` (tmux-trimmed trailing space with cursor at x=2), and
  // `(shift+tab to cycle)` mode placeholders inside the composer (which must never be mistaken
  // for footerRow or prompt_draft).
  it("classifies real agy 1.6.4 live TUI frames across default/auto/accept-edits/plan modes, active turns, and agent-badge drafts (ticket 015)", () => {
    const rule = "─".repeat(80);

    // 1. Default/locked mode idle: bare `>` (tmux trimmed trailing space) + `? for shortcuts` footer.
    const lockedIdle = [
      "────────────────────────────────────────────────────────────",
      "> Earlier user prompt in scrollback",
      "",
      "  Ready for an assignment.",
      "",
      rule,
      ">",
      rule,
      "? for shortcuts",
      "",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(lockedIdle)).toMatchObject({
      state: "agent_idle",
      reason: "empty_composer",
    });
    expect(
      inspectAntigravityComposerInput({
        screen: lockedIdle,
        cursor: { x: 2, y: 6, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({ state: "empty", cursorAtEnd: true });
    expect(
      annotateAntigravityInputBox(lockedIdle, { x: 2, y: 6, width: 80, height: 24 }),
    ).toMatchObject({ status: "empty", confidence: "high" });

    // 2. Auto / Accept-edits / Plan mode placeholders must classify as empty/idle (NEVER prompt_draft
    //    and NEVER matching the composer line as footerRow!).
    for (const placeholder of [
      "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
      "Plan mode: research & plan only (shift+tab to cycle)",
    ]) {
      const modeIdle = [
        "────────────────────────────────────────────────────────────",
        "> Earlier startup identity prompt that must not be read as a draft",
        "",
        "  Ready for an assignment.",
        "",
        rule,
        `> ${placeholder}`,
        rule,
        "? for shortcuts",
      ].join("\n");
      expect(classifyAntigravityPaneActivity(modeIdle)).toMatchObject({
        state: "agent_idle",
        reason: "empty_composer",
        evidence: placeholder,
      });

      const styledModeIdle = [
        "  Ready for an assignment.",
        `\x1b[90m${rule}`,
        `\x1b[94m>\x1b[39m \x1b[90m${placeholder}\x1b[39m`,
        `\x1b[90m${rule}`,
        "? for shortcuts\x1b[39m",
      ].join("\n");
      expect(
        inspectAntigravityComposerInput({
          screen: styledModeIdle,
          cursor: { x: 2, y: 2, width: 80, height: 24 },
          inMode: false,
        }),
      ).toMatchObject({ state: "empty", cursorAtEnd: true, suggestionRows: [placeholder] });
      expect(
        annotateAntigravityInputBox(styledModeIdle, { x: 2, y: 2, width: 80, height: 24 }),
      ).toMatchObject({ status: "likely-suggestion", confidence: "high" });
    }

    // 3. Active turn in Auto mode with `esc to cancel` footer -> agent_active (NOT prompt_draft).
    const activeAuto = [
      "● Ran 1 command (ctrl+o to expand)",
      "⣷ Running command...",
      rule,
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      rule,
      "esc to cancel",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(activeAuto)).toMatchObject({
      state: "agent_active",
      reason: "active_turn_indicator",
    });

    // 4. Draft typed into composer where agy 1.6.4 replaces `? for shortcuts` with `<agent> (<model> · <effort>)  /agents`.
    const draftWithAgentFooter = [
      "  Ready for an assignment.",
      `\x1b[90m${rule}`,
      "\x1b[94m>\x1b[39m unsent operator draft text",
      `\x1b[90m${rule}`,
      "\x1b[39m   \x1b[94mopenrig-demo-worker-a\x1b[39m \x1b[2m(Claude Sonnet 5.5 · low)\x1b[0m  \x1b[94m/agents",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(draftWithAgentFooter)).toMatchObject({
      state: "attention",
      reason: "prompt_draft",
    });
    expect(
      inspectAntigravityComposerInput({
        screen: draftWithAgentFooter,
        cursor: { x: 28, y: 2, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({ state: "text", rows: ["unsent operator draft text"], cursorAtEnd: true });
    expect(
      annotateAntigravityInputBox(draftWithAgentFooter, { x: 28, y: 2, width: 80, height: 24 }),
    ).toMatchObject({ status: "typed", confidence: "high" });

    // 5. Live agy 1.6.4 Question card with `esc to cancel ... ⚑ 1 needs you · alt+[ agents` footer.
    const liveQuestion = [
      "Question",
      rule,
      "",
      "Question 1/1: Pick a color",
      "",
      "> 1. Red",
      "  2. Blue",
      "  3. Write-in...",
      "",
      "  ↑/↓ Navigate · enter Select · esc Skip",
      "esc to cancel                                       ⚑ 1 needs you · alt+[ agents",
    ].join("\n");
    expect(detectAntigravityPromptCard(liveQuestion)).toMatchObject({
      kind: "ask_question",
      reason: "selection_prompt",
      allowsEscDismiss: true,
    });
    expect(classifyAntigravityPaneActivity(liveQuestion)).toMatchObject({
      state: "attention",
      reason: "selection_prompt",
    });

    // 6. PR #6 P1-1 regression: multiline draft containing an inner shorter/indented rule and
    //    quoted `>` must NOT form a false empty composer frame.
    const multilineDraftWithInnerRule = [
      rule,
      "> Explain this",
      "  ──────",
      "  >",
      rule,
      "agent (model) /agents",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(multilineDraftWithInnerRule)).toMatchObject({
      state: "attention",
      reason: "prompt_draft",
    });
    expect(
      inspectAntigravityComposerInput({
        screen: multilineDraftWithInnerRule,
        cursor: { x: 4, y: 3, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({
      state: "text",
      rows: ["Explain this", "──────", ">"],
    });
    expect(
      annotateAntigravityInputBox(multilineDraftWithInnerRule, { x: 4, y: 3, width: 80, height: 24 }),
    ).toMatchObject({ status: "typed" });

    // 6b. PR #6 P1-1 follow-up regression: if a framed layout fails geometry/prompt validation
    //     (e.g. indented first line `  > Explain this` followed by `    >`), it must fail closed
    //     rather than falling through into the unframed scanner and reading `    >` as empty.
    const framedIndentedDraft = [
      rule,
      "  > Explain this",
      "    >",
      rule,
      "agent (model) /agents",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(framedIndentedDraft)).toMatchObject({
      state: "unknown",
      reason: "unrecognized_screen",
    });
    expect(
      inspectAntigravityComposerInput({
        screen: framedIndentedDraft,
        cursor: { x: 6, y: 2, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({ state: "unknown", unknownReason: "unrecognized_composer" });
    expect(
      annotateAntigravityInputBox(framedIndentedDraft, { x: 6, y: 2, width: 80, height: 24 }),
    ).toMatchObject({ status: "no-input-box" });

    // 7. PR #6 P1-2 regression: authored prose mentioning `Plan:` and `(shift+tab to cycle)` must
    //    NOT match the verified agy mode placeholders (neither in plain capture nor unstyled snapshot).
    const proseLookingLikeMode = [
      rule,
      "> Plan: write tests (shift+tab to cycle)",
      rule,
      "agent (model) /agents",
    ].join("\n");
    expect(classifyAntigravityPaneActivity(proseLookingLikeMode)).toMatchObject({
      state: "attention",
      reason: "prompt_draft",
    });
    expect(
      inspectAntigravityComposerInput({
        screen: proseLookingLikeMode,
        cursor: { x: 2, y: 1, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({
      state: "text",
      rows: ["Plan: write tests (shift+tab to cycle)"],
    });
    expect(
      annotateAntigravityInputBox(proseLookingLikeMode, { x: 2, y: 1, width: 80, height: 24 }),
    ).toMatchObject({ status: "unknown" });
    expect(
      annotateAntigravityInputBox(proseLookingLikeMode, { x: 42, y: 1, width: 80, height: 24 }),
    ).toMatchObject({ status: "typed" });

    // Styled non-faint text matching a real placeholder word-for-word must NOT be classified empty.
    const styledTypedModeText = [
      `\x1b[90m${rule}`,
      "\x1b[94m>\x1b[39m \x1b[0mPlan mode: research & plan only (shift+tab to cycle)",
      `\x1b[90m${rule}`,
      "? for shortcuts\x1b[39m",
    ].join("\n");
    expect(
      inspectAntigravityComposerInput({
        screen: styledTypedModeText,
        cursor: { x: 2, y: 1, width: 80, height: 24 },
        inMode: false,
      }),
    ).toMatchObject({
      state: "text",
      rows: ["Plan mode: research & plan only (shift+tab to cycle)"],
    });
    expect(
      annotateAntigravityInputBox(styledTypedModeText, { x: 2, y: 1, width: 80, height: 24 }),
    ).toMatchObject({ status: "unknown" });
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
