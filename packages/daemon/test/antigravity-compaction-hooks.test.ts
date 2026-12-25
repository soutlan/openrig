import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_RESTORE_PROMPT_PREFIX,
  antigravityRestorePendingMarkerPath,
  writeAntigravityRestorePendingMarker,
} from "../src/domain/antigravity-compaction-spec.js";

const BRIDGE = resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/compaction-restore-bridge.cjs");
const REFOCUS = resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/refocus.cjs");
const SEAT = "dev-agy@demo";
const UUID_A = "11111111-2222-3333-4444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("Antigravity compaction restore bridge and refocus hooks (ticket 014)", () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agy-compaction-hooks-"));
    home = join(root, "openrig-home");
    mkdirSync(home, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function runBridge(runtime: "antigravity" | "claude", payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) {
    const args = runtime === "antigravity" ? [BRIDGE, "--runtime", "antigravity"] : [BRIDGE];
    const res = spawnSync(process.execPath, args, {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: {
        ...process.env,
        OPENRIG_HOME: home,
        OPENRIG_SESSION_NAME: SEAT,
        RIGGED_HOME: "",
        ...extraEnv,
      },
    });
    expect(res.status, res.stderr).toBe(0);
    return { stdout: res.stdout || "", stderr: res.stderr || "" };
  }

  function makeRefocusFixture() {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const trace = join(bin, "trace");
    const rig = join(bin, "rig");
    const transcriptFull = join(root, "brain", UUID_A, ".system_generated", "logs", "transcript_full.jsonl");
    const transcriptCompact = join(root, "brain", UUID_A, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(transcriptFull), { recursive: true });
    writeFileSync(transcriptFull, "x".repeat(200), "utf8");
    writeFileSync(transcriptCompact, "x".repeat(120), "utf8");
    writeFileSync(trace, '#!/bin/sh\nprintf "WORK TRACE: antigravity active objective"\nexit 0\n');
    writeFileSync(rig, '#!/bin/sh\nprintf "{}"\n');
    chmodSync(trace, 0o755);
    chmodSync(rig, 0o755);

    const runRefocus = (payload: Record<string, unknown>, runtime: "antigravity" | "claude" = "antigravity") => {
      const res = spawnSync(process.execPath, [REFOCUS, "--runtime", runtime], {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          OPENRIG_HOME: home,
          OPENRIG_SESSION_NAME: SEAT,
          OPENRIG_REFOCUS_ENABLED: "1",
          OPENRIG_REFOCUS_NOW: "",
          OPENRIG_REFOCUS_CONTENT_REF: "",
          OPENRIG_REFOCUS_CONTENT_FILE: "",
          OPENRIG_REFOCUS_TREES: "work",
          OPENRIG_REFOCUS_WORK_NODE: root,
          OPENRIG_WORKSPACE_ROOT: root,
          PYTHON: trace,
        },
      });
      expect(res.status, res.stderr).toBe(0);
      return { stdout: res.stdout || "", stderr: res.stderr || "" };
    };

    return { transcriptFull, transcriptCompact, runRefocus };
  }

  it("bridge emits agy injectSteps.systemMessage once on PreInvocation(0) restore prompt, skips /compact & invocationNum > 0, and honors managedRefocusPending", () => {
    const mapPath = join(root, "maps", "restore-map.md");
    mkdirSync(dirname(mapPath), { recursive: true });
    writeFileSync(mapPath, "# Antigravity restore map\n", "utf8");
    const transcriptFull = join(root, "brain", UUID_A, ".system_generated", "logs", "transcript_full.jsonl");
    const transcriptCompact = join(root, "brain", UUID_A, ".system_generated", "logs", "transcript.jsonl");

    // Write daemon-side pending restore marker (and verify stale .expected.json sentinel is cleared).
    const sentinel = join(home, "compaction", "restore-pending", `${SEAT}.expected.json`);
    mkdirSync(dirname(sentinel), { recursive: true });
    writeFileSync(sentinel, JSON.stringify({ version: 1, sessionName: SEAT, sessionId: UUID_A }), "utf8");

    const written = writeAntigravityRestorePendingMarker({
      sessionName: SEAT,
      attemptId: "att-agy-1",
      mapPath,
      sessionId: UUID_A,
      transcriptPath: transcriptFull,
      openrigHome: home,
      policy: {
        enabled: true,
        thresholdPercent: 80,
        preCompactInstruction: "",
        compactInstruction: "keep all open PR decisions",
        messageInline: "re-read the restore map first",
        messageFilePath: "",
        postRestoreAuditInstruction: "",
      },
    });
    expect(written.managedRefocusPending).toBe(true);
    expect(written.runtime).toBe("antigravity");
    expect(written.postCompactInstruction).toContain("keep all open PR decisions");
    expect(written.postCompactInstruction).toContain("re-read the restore map first");

    // 1. PreInvocation for bare /compact itself -> skipped (marker stays undelivered).
    const onCompact = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "/compact",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(onCompact.stdout.trim()).toBe("");

    // 2. Mid-turn PreInvocation(invocationNum: 1) -> skipped.
    const onSubTurn = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 1,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nRestoring now.`,
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(onSubTurn.stdout.trim()).toBe("");

    // 3. Unrelated peer prompt while managedRefocusPending is true -> held (no premature delivery).
    const onPeer = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "Hey peer, quick status check",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(onPeer.stdout.trim()).toBe("");

    // 4. Wrong conversation UUID -> premise mismatch, refused.
    const onWrongConv = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nRestoring now.`,
      session_id: UUID_B,
      transcript_path: join(root, "brain", UUID_B, ".system_generated", "logs", "transcript.jsonl"),
    });
    expect(onWrongConv.stdout.trim()).toBe("");

    // 5. Actionable OpenRig restore prompt on PreInvocation(invocationNum: 0) with transcript.jsonl ->
    // normalizes transcript.jsonl <-> transcript_full.jsonl and emits agy injectSteps.systemMessage JSON!
    const delivered = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nPlease read ${mapPath}.`,
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    const parsed = JSON.parse(delivered.stdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      hookSpecificOutput?: unknown;
    };
    expect(parsed.hookSpecificOutput).toBeUndefined();
    expect(parsed.injectSteps).toHaveLength(1);
    const msg = parsed.injectSteps![0]!.systemMessage!.systemMessage!;
    expect(msg).toContain("OpenRig compaction restore context is available for this Antigravity session.");
    expect(msg).toContain(mapPath);
    expect(msg).toContain("keep all open PR decisions");
    expect(msg).toContain("re-read the restore map first");

    // Marker updated with deliveryCount: 1 -> second PreInvocation(0) does NOT double-inject.
    const markerOnDisk = JSON.parse(readFileSync(antigravityRestorePendingMarkerPath(home, SEAT), "utf8"));
    expect(markerOnDisk.deliveryCount).toBe(1);
    expect(markerOnDisk.deliveredAt).toBeTruthy();

    const second = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nRepeat.`,
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(second.stdout.trim()).toBe("");
  });

  it("refocus --runtime antigravity arms on Stop(TERMINAL_CUSTOM_HOOK), respects managedRefocusPending, and emits injectSteps.systemMessage once", () => {
    const { transcriptFull, transcriptCompact, runRefocus } = makeRefocusFixture();
    const mapPath = join(root, "maps", "restore-map.md");
    mkdirSync(dirname(mapPath), { recursive: true });
    writeFileSync(mapPath, "# Map\n", "utf8");

    // Stage managed restore-pending marker so refocus knows to wait for the restore prompt.
    writeAntigravityRestorePendingMarker({
      sessionName: SEAT,
      attemptId: "att-agy-2",
      mapPath,
      sessionId: UUID_A,
      transcriptPath: transcriptFull,
      openrigHome: home,
      policy: {
        enabled: true,
        thresholdPercent: 80,
        preCompactInstruction: "",
        compactInstruction: "",
        messageInline: "",
        messageFilePath: "",
        postRestoreAuditInstruction: "",
      },
    });

    // Normal Stop(TERMINAL_END_TURN) does NOT arm PostCompact.
    expect(runRefocus({
      hook_event_name: "Stop",
      terminationReason: "TERMINAL_END_TURN",
      fullyIdle: true,
      lastUserInput: "normal prompt",
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");

    // PreInvocation for /compact does not trigger anything.
    expect(runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "/compact",
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");

    // Stop(TERMINAL_CUSTOM_HOOK, fullyIdle: true) after /compact arms PostCompact (extracting UUID from brain/<uuid>/).
    expect(runRefocus({
      hook_event_name: "Stop",
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      fullyIdle: true,
      lastUserInput: "/compact",
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");

    const statePath = join(home, "refocus", `${SEAT}__${UUID_A}.json`);
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ pendingOn: "PostCompact" });

    // Peer prompt while managedRefocusPending is active -> held (not consumed!).
    expect(runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "unrelated peer message",
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ pendingOn: "PostCompact" });

    // invocationNum > 0 -> skipped (not consumed!).
    expect(runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 1,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nRestoring.`,
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");
    expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ pendingOn: "PostCompact" });

    // Actionable restore prompt on PreInvocation(invocationNum: 0) -> emits injectSteps.systemMessage ONCE!
    const delivered = runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nRestoring.`,
      transcript_path: transcriptCompact,
    });
    const parsed = JSON.parse(delivered.stdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      hookSpecificOutput?: unknown;
    };
    expect(parsed.hookSpecificOutput).toBeUndefined();
    expect(parsed.injectSteps).toHaveLength(1);
    expect(parsed.injectSteps![0]!.systemMessage!.systemMessage).toContain("REFOCUS (just compacted");
    expect(parsed.injectSteps![0]!.systemMessage!.systemMessage).toContain("WORK TRACE: antigravity active objective");

    // Consumed: next PreInvocation(0) does not double-inject.
    expect(JSON.parse(readFileSync(statePath, "utf8")).pendingOn).toBeUndefined();
    expect(runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nSecond time.`,
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");
  });

  it("refocus --runtime antigravity delivers on the next normal prompt after a manual /compact with no managed marker", () => {
    const { transcriptCompact, runRefocus } = makeRefocusFixture();

    expect(runRefocus({
      hook_event_name: "Stop",
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      fullyIdle: true,
      lastUserInput: "/compact",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    }).stdout.trim()).toBe("");

    const delivered = runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "continue working on the task",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    const parsed = JSON.parse(delivered.stdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    expect(parsed.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("REFOCUS (just compacted");
  });

  it("preserves Claude bridge and refocus hookSpecificOutput.additionalContext format unchanged", () => {
    const markerPath = antigravityRestorePendingMarkerPath(home, SEAT);
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(markerPath, JSON.stringify({
      version: 1,
      sessionName: SEAT,
      outputDir: "/tmp/claude-packet",
      deliveryCount: 0,
      deliveredAt: null,
    }), "utf8");

    const bridgeOut = runBridge("claude", { hook_event_name: "UserPromptSubmit" });
    const bridgeJson = JSON.parse(bridgeOut.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
      injectSteps?: unknown;
    };
    expect(bridgeJson.injectSteps).toBeUndefined();
    expect(bridgeJson.hookSpecificOutput?.additionalContext).toContain("OpenRig compaction restore packet is available for this Claude session.");

    const { transcriptFull, runRefocus } = makeRefocusFixture();
    runRefocus({ hook_event_name: "PostCompact", session_id: "claude-occ", transcript_path: transcriptFull }, "claude");
    const refocusOut = runRefocus({
      hook_event_name: "UserPromptSubmit",
      session_id: "claude-occ",
      prompt: "continue",
      transcript_path: transcriptFull,
    }, "claude");
    const refocusJson = JSON.parse(refocusOut.stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
      injectSteps?: unknown;
    };
    expect(refocusJson.injectSteps).toBeUndefined();
    expect(refocusJson.hookSpecificOutput?.additionalContext).toContain("REFOCUS (just compacted");
  });

  // PR #5 P2-2 regression: a delivered managed marker must NOT suppress refocus on a later manual /compact.
  it("clears managedRefocusPending on delivery and ignores delivered markers in refocus after a later manual /compact (P2-2)", () => {
    const { transcriptFull, transcriptCompact, runRefocus } = makeRefocusFixture();
    const mapPath = join(root, "maps", "restore-map.md");
    mkdirSync(dirname(mapPath), { recursive: true });
    writeFileSync(mapPath, "# Map\n", "utf8");

    writeAntigravityRestorePendingMarker({
      sessionName: SEAT,
      attemptId: "att-agy-cycle-1",
      mapPath,
      sessionId: UUID_A,
      transcriptPath: transcriptFull,
      openrigHome: home,
      policy: {
        enabled: true,
        thresholdPercent: 80,
        preCompactInstruction: "",
        compactInstruction: "",
        messageInline: "",
        messageFilePath: "",
        postRestoreAuditInstruction: "",
      },
    });

    // Complete cycle 1: Stop(TERMINAL_CUSTOM_HOOK) -> bridge + refocus deliver on the restore prompt.
    runRefocus({
      hook_event_name: "Stop",
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      fullyIdle: true,
      lastUserInput: "/compact",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    const deliveredBridge = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nCycle 1 restore.`,
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(JSON.parse(deliveredBridge.stdout).injectSteps).toHaveLength(1);
    const deliveredRefocus = runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: `${ANTIGRAVITY_RESTORE_PROMPT_PREFIX}\nCycle 1 restore.`,
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(JSON.parse(deliveredRefocus.stdout).injectSteps).toHaveLength(1);

    // Bridge must have cleared managedRefocusPending on disk upon delivery.
    const markerPath = antigravityRestorePendingMarkerPath(home, SEAT);
    const markerAfter = JSON.parse(readFileSync(markerPath, "utf8")) as {
      deliveryCount?: number;
      managedRefocusPending?: boolean;
    };
    expect(markerAfter.deliveryCount).toBe(1);
    expect(markerAfter.managedRefocusPending).toBe(false);

    // Now the operator runs a manual /compact shortly afterward (no new daemon marker written).
    runRefocus({
      hook_event_name: "Stop",
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      fullyIdle: true,
      lastUserInput: "/compact",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });

    // Next normal prompt MUST receive refocus immediately (NOT held for 10 minutes).
    const afterManual = runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "continue working after manual compact",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(JSON.parse(afterManual.stdout).injectSteps?.[0]?.systemMessage?.systemMessage).toContain("REFOCUS (just compacted");

    // Defense in depth: even if a legacy delivered marker still had managedRefocusPending: true,
    // refocus must ignore any marker with deliveryCount > 0.
    writeFileSync(markerPath, JSON.stringify({
      ...markerAfter,
      managedRefocusPending: true,
      deliveryCount: 1,
    }), "utf8");
    runRefocus({
      hook_event_name: "Stop",
      terminationReason: "TERMINAL_CUSTOM_HOOK",
      fullyIdle: true,
      lastUserInput: "/compact",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    const afterLegacyManual = runRefocus({
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "another normal prompt",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    });
    expect(JSON.parse(afterLegacyManual.stdout).injectSteps?.[0]?.systemMessage?.systemMessage).toContain("REFOCUS (just compacted");
  });

  // PR #5 P2-4 regression: an undelivered managed marker older than MANAGED_RESTORE_HOLD_MS
  // must expire silently instead of injecting compaction restore context on an ordinary prompt.
  it("expires stale undelivered managed markers after 10 minutes without injecting on ordinary prompts (P2-4)", () => {
    const mapPath = join(root, "maps", "restore-map.md");
    mkdirSync(dirname(mapPath), { recursive: true });
    writeFileSync(mapPath, "# Map\n", "utf8");
    const transcriptFull = join(root, "brain", UUID_A, ".system_generated", "logs", "transcript_full.jsonl");
    const transcriptCompact = join(root, "brain", UUID_A, ".system_generated", "logs", "transcript.jsonl");
    const createdAtMs = Date.parse("2026-12-25T12:00:00.000Z");

    writeAntigravityRestorePendingMarker({
      sessionName: SEAT,
      attemptId: "att-agy-stale",
      mapPath,
      sessionId: UUID_A,
      transcriptPath: transcriptFull,
      openrigHome: home,
      now: () => createdAtMs,
      policy: {
        enabled: true,
        thresholdPercent: 80,
        preCompactInstruction: "",
        compactInstruction: "",
        messageInline: "",
        messageFilePath: "",
        postRestoreAuditInstruction: "",
      },
    });

    // 15 minutes later (> 10 min hold), an ordinary prompt arrives: MUST NOT inject, and marks expired.
    const fifteenMinLater = new Date(createdAtMs + 15 * 60_000).toISOString();
    const firstOrdinary = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "normal user prompt 15 minutes later",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    }, { OPENRIG_TEST_CLOCK_NOW: fifteenMinLater });
    expect(firstOrdinary.stdout.trim()).toBe("");

    const markerAfter = JSON.parse(readFileSync(antigravityRestorePendingMarkerPath(home, SEAT), "utf8")) as {
      managedRefocusPending?: boolean;
      expiredAt?: string;
      deliveryCount?: number;
    };
    expect(markerAfter.managedRefocusPending).toBe(false);
    expect(markerAfter.expiredAt).toBe(fifteenMinLater);
    expect(markerAfter.deliveryCount).toBe(0);

    // A second ordinary prompt after expiry must STILL not inject!
    const secondOrdinary = runBridge("antigravity", {
      hook_event_name: "PreInvocation",
      invocationNum: 0,
      lastUserInput: "second normal user prompt",
      session_id: UUID_A,
      transcript_path: transcriptCompact,
    }, { OPENRIG_TEST_CLOCK_NOW: new Date(createdAtMs + 16 * 60_000).toISOString() });
    expect(secondOrdinary.stdout.trim()).toBe("");
  });
});
