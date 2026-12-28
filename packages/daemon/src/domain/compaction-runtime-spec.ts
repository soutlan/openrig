import type { RestorePacketClaim } from "./compaction-packet-retention.js";
import type { ClaudeCompactionPolicy, SettingsStore } from "./user-settings/settings-store.js";

/**
 * Runtime-neutral snapshot of an automatic compaction policy.
 * Matches Claude, Codex, and future Antigravity compaction policy shapes.
 */
export type CompactionPolicySnapshot = ClaudeCompactionPolicy;

/** Result of inspecting a seat's durable continuity recap before recovery. */
export interface DurableRecapInspection {
  /** Absolute path to the seat's durable recap file (e.g. `<topology.root>/rigs/<rig>/seats/<seat>/RECAP.md`), or null if unresolvable. */
  path: string | null;
  /** True when the durable recap exists as a readable regular file with non-empty content. */
  exists: boolean;
  /** True when the durable recap carries the active preparation attempt's exact completion marker. */
  matchesAttempt: boolean;
  /** Optional diagnostic detail when missing, unreadable, or mismatched. */
  detail?: string;
}

/** Recorded when the native runtime compacted BEFORE OpenRig submitted `/compact`. */
export interface EarlyNativeCompactionInfo {
  attemptId: string;
  observedAt: string;
  recapPath: string | null;
  recapPresent: boolean;
  detail: string;
}

/** Recorded when durable recap storage was missing or unreadable at post-compaction recovery. */
export interface MissingRecapInfo {
  attemptId: string;
  recapPath: string | null;
  detectedAt: string;
  detail: string;
}

/**
 * Runtime-specific hooks for parameterizing `ClaudeCompactionEnforcer` across runtimes
 * (`claude-code`, `codex`, and future `antigravity`) without cloning the enforcer state machine.
 */
export interface CompactionRuntimeSpec {
  /** Canonical OpenRig runtime identifier handled by this enforcer (`claude-code` | `codex` | `antigravity`). */
  readonly runtime: string;
  /** Human-readable runtime name for operator error/status messages. */
  readonly runtimeLabel: string;
  /** Resolve this runtime's independent compaction policy snapshot from SettingsStore. */
  resolvePolicy(settingsStore: SettingsStore, context?: import("./compaction-threshold-overrides.js").ThresholdContext): CompactionPolicySnapshot;
  /** Optional fallback transcript path lookup by native conversation id when the attempt/poll lacks one. */
  resolveTranscriptPath?(sessionId: string): string | null;
  /** Require a known native conversation id (`sessionId`) before starting preparation (unless `--skip-map`). */
  readonly requireConversationIdForPreparation?: boolean;
  /** Build the completion marker for a preparation attempt. */
  buildMarker?(input: {
    attemptId: string;
    sessionName: string;
    occupantGeneration: string | null;
    sessionId: string | null;
  }): string;
  /** Resolve the durable preparation artifact path and optional sandbox-writable draft path. */
  resolvePreparationArtifact?(input: {
    sessionName: string;
    attemptId: string;
    attemptDir: string;
    openrigHome: string;
    settingsStore: SettingsStore;
  }): {
    /** Durable artifact path verified before compaction and surfaced in `--state`. */
    artifactPath: string;
    /** Optional sandbox-writable draft path passed to the prep prompt (e.g. for `rig context recap-write --file`). */
    draftPath?: string;
    /** Best-effort directory setup (e.g. creating `rigs/<rig>` under topology root without following symlinks). */
    ensureReady?: () => void;
  };
  /** Check whether the preparation artifact is complete (and publish atomically if `publish` is true). */
  checkPreparationReady?(input: {
    sessionName: string;
    attemptId: string;
    occupantGeneration: string | null;
    mapPath: string;
    marker: string;
    sessionId?: string | null;
    currentSessionId?: string | null;
    publish: boolean;
  }): boolean;
  /** Build the pre-compaction preparation prompt delivered on the normal user channel. */
  buildPrepPrompt?(input: {
    sessionName: string;
    usedPercentage: number | null;
    sampledAt?: string | null;
    thresholdPercent: number;
    tokenReason?: string;
    preCompactInstruction?: string | null;
    overflowCompactInstruction?: string | null;
    attemptId: string;
    mapPath: string;
    draftPath?: string;
    marker: string;
    mode: "automatic" | "manual";
    deadlineAt: number | null;
    constructedAt: number;
    sessionId?: string | null;
  }): string;
  /** Compose the `/compact` command string for this runtime. */
  composeCompactCommand?(input: {
    compactInstruction: string;
    mapPath: string | null;
  }): { command: string; mapPathInCommand: boolean; instructionInCommand: boolean };
  /**
   * When true, preparation prompts are gated on the seat being idle (and not at a permission prompt)
   * so preparation never injects into or redirects an active turn.
   */
  readonly requireIdleForPreparation?: boolean;
  /**
   * When true, submitting `/compact` enforces an empty composer (`preserveInput: true` and no `allowDraftWhileIdle`),
   * refusing to send if any draft text or unreadable composer is present.
   */
  readonly requireEmptyComposerForCompact?: boolean;
  /**
   * When false, a `not_run` transcript evidence verdict after `compactSignalWaitMs` fails immediately as
   * `no_compact_boundary` instead of waiting for `lateCompactSignalWatchMs`. Default: true (Claude behavior).
   */
  readonly waitOnNotRunAfterSignalTimeout?: boolean;
  /** Optional hook executed immediately before `/compact` is written (e.g. daemon-written restore markers). */
  onBeforeCompactWrite?(input: {
    sessionName: string;
    attemptId: string;
    mapPath: string;
    sessionId?: string | null;
    transcriptPath?: string | null;
    openrigHome: string;
    policy: CompactionPolicySnapshot;
  }): void;
  /** Optional best-effort cleanup for a daemon-written pending restore marker when an attempt is not sent, cancelled, or unconfirmed. */
  clearPendingRestoreMarker?(input: {
    sessionName: string;
    attemptId?: string | null;
    openrigHome: string;
  }): void;
  /** First post-compaction stage owed after `/compact` is confirmed (default: `"turn_boundary"`). */
  readonly firstPostCompactStage?: "turn_boundary" | "restore_prompt";
  /** When true, skip `compliance_prompt` if `policy.postRestoreAuditInstruction` is blank. Default: false. */
  readonly skipEmptyCompliancePrompt?: boolean;
  /** Whether to watch for Claude's `RESTORED-*.md` uptake note beside `mapPath`. Default: true. */
  readonly watchRestoreUptakeFile?: boolean;
  /**
   * Detect whether the native runtime already compacted this conversation at or after `sinceMs`
   * BEFORE OpenRig submitted `/compact` (e.g. Codex native auto-compaction during preparation).
   */
  detectNativeCompactionBeforePrep?(input: {
    transcriptPath: string | null | undefined;
    sinceMs: number;
    sessionId: string | null | undefined;
  }): { compacted: true; observedAt: number } | { compacted: false };
  /** Inspect the seat's durable recap storage right before recovery / after early native compaction. */
  inspectDurableRecap?(input: {
    sessionName: string;
    mapPath: string;
    marker: string;
    settingsStore: SettingsStore;
  }): DurableRecapInspection;
  /** Build the post-compaction recovery/restore prompt. */
  buildRestorePrompt?(input: {
    sessionName: string;
    openrigHome: string;
    attemptMapPath?: string | null;
    overflowCompactInstruction?: string | null;
    noMapRequired?: boolean;
    transcriptPath?: string | null;
    sessionId?: string | null;
    postCompactInstruction?: string | null;
    postCompactInstructionFilePath?: string | null;
    userHome?: string;
    ignoredWrongSeatExtra?: boolean;
    packetClaim?: RestorePacketClaim | null;
    nativeCompactedBeforePrep?: EarlyNativeCompactionInfo | null;
    recapInspection?: DurableRecapInspection | null;
  }): string;
  /** Build the post-restore audit prompt (used when `compliance_prompt` runs). */
  buildCompliancePrompt?(postRestoreAuditInstruction?: string | null): string;
}
