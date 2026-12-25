// Antigravity (agy) 3-rung activity & needs-input arbitration helpers:
//  - Hook normalization (PreInvocation, PreToolUse/PostToolUse ask_question, Stop fullyIdle, PermissionPromptConfirmed/Cleared)
//  - Self-report statusLine sidecar reading verified against live pane PID + occupant generation
//  - Lost/timed-out PermissionPromptCleared (and rising PermissionPromptConfirmed) edge reconciliation
//  - Session identity persistence & cross-runtime hook filtering
// Kept in a dedicated module so upstream hotspots (agent-activity-store, routes/activity,
// seat-activity-service, startup) stay limited to thin 1-5 line delegation hooks.

import type { Context } from "hono";
import type { ActivityEvidence, NeedsInput } from "./activity-taxonomy.js";
import type { AgentActivity, SeatIdentityVerdict } from "./types.js";
import type { StructuralObservation } from "./seat-structural-activity-service.js";
import type { SessionRegistry } from "./session-registry.js";
import type { EventBus } from "./event-bus.js";
import type { AgentActivityStore } from "./agent-activity-store.js";
import { FRESHNESS_THRESHOLD_MS } from "./context-usage-store.js";
import { validateResumeToken } from "./resume-token-validation.js";
import { lstartToMinTs } from "./codex-thread-id.js";
import { extractAntigravityObservedMetadata } from "./antigravity-telemetry.js";
import { ANTIGRAVITY_RUNTIME } from "../adapters/antigravity-launch.js";

export const ANTIGRAVITY_SELF_REPORT_SOURCE = "antigravity:statusline" as const;
export const ANTIGRAVITY_STRUCTURAL_PROMPT_SOURCE = "antigravity:structural-prompt" as const;

const ANTIGRAVITY_DIALOG_REASONS: ReadonlySet<string> = new Set([
  "selection_prompt",
  "permission_prompt",
  "hook_trust_gate",
]);

export interface NormalizedAntigravityHook {
  hookEvent: string;
  subtype: string | null;
}

/**
 * Normalize native Antigravity (`agy`) hook events onto OpenRig's canonical hook vocabulary:
 *  - PreInvocation -> UserPromptSubmit (running)
 *  - PreToolUse(ask_question) -> Notification(elicitation_dialog) (needs_input)
 *  - PostToolUse(ask_question) -> active(ask_question) (running)
 *  - Stop(fullyIdle: false) -> active(not_fully_idle) (running — turn continues)
 *  - Stop(fullyIdle: true | omitted) -> Stop (idle)
 *  - PermissionPromptConfirmed / PermissionPromptCleared -> preserved verbatim
 */
export function normalizeAntigravityHookInput(input: {
  seatRuntime: string | null;
  hookEvent: string;
  subtype: string | null;
  fullyIdle?: boolean | null;
  terminationReason?: string | null;
}): NormalizedAntigravityHook {
  if (input.seatRuntime !== ANTIGRAVITY_RUNTIME) {
    return { hookEvent: input.hookEvent, subtype: input.subtype };
  }

  if (input.hookEvent === "PreInvocation") {
    return { hookEvent: "UserPromptSubmit", subtype: input.subtype };
  }

  if (input.hookEvent === "PreToolUse" && input.subtype === "ask_question") {
    return { hookEvent: "Notification", subtype: "elicitation_dialog" };
  }

  if (input.hookEvent === "PostToolUse" && input.subtype === "ask_question") {
    return { hookEvent: "active", subtype: "ask_question" };
  }

  if (input.hookEvent === "Stop") {
    if (input.fullyIdle === false || input.subtype === "not_fully_idle") {
      return { hookEvent: "active", subtype: "not_fully_idle" };
    }
    return {
      hookEvent: "Stop",
      subtype: input.terminationReason ?? input.subtype,
    };
  }

  return { hookEvent: input.hookEvent, subtype: input.subtype };
}

/**
 * Translate Antigravity-specific hook events whose store state is `unknown`
 * (notably `PermissionPromptCleared` from the statusLine edge relay) into
 * oracle evidence that clears needsInput without erasing working/idle activity.
 */
export function antigravityHookEvidenceOverride(input: {
  runtime: string | null;
  activity: AgentActivity;
  base: Omit<ActivityEvidence, "activity" | "needsInput">;
}): ActivityEvidence | null {
  if (input.runtime !== ANTIGRAVITY_RUNTIME) return null;
  if (input.activity.rawEvent === "PermissionPromptCleared") {
    return {
      ...input.base,
      needsInput: { count: 0, reason: null },
    };
  }
  return null;
}

/**
 * When a `PermissionPromptCleared` edge relay was lost or timed out
 * (under the statusLine hook budget), a strictly newer verified `antigravity:statusline`
 * self-report observing `tool_confirmation_pending: false` (`needsInput.count === 0`)
 * MUST supersede a stale `lifecycle-hooks` `permission_prompt` so `needs_input` cannot stick.
 *
 * CRITICAL: NEVER supersede `elicitation_dialog` (`ask_question`), because `agy`'s
 * statusLine has a blind spot for `AskQuestion` (`agent_state: "tool_use"` with
 * `tool_confirmation_pending` omitted/false).
 */
export function shouldSupersedeAntigravityPermissionPrompt(
  seatRuntime: string | null | undefined,
  hooksEv: ActivityEvidence | null,
  selfEv: ActivityEvidence | null,
): boolean {
  if (seatRuntime !== ANTIGRAVITY_RUNTIME) return false;
  if (!hooksEv?.needsInput || hooksEv.needsInput.count <= 0) return false;
  if (hooksEv.needsInput.reason !== "permission_prompt") return false;
  if (!selfEv || selfEv.sourceId !== ANTIGRAVITY_SELF_REPORT_SOURCE) return false;
  if (!selfEv.needsInput || selfEv.needsInput.count !== 0) return false;
  const selfAt = Date.parse(selfEv.observedAt);
  const hooksAt = Date.parse(hooksEv.observedAt);
  return Number.isFinite(selfAt) && Number.isFinite(hooksAt) && selfAt > hooksAt;
}

/**
 * Structural `needs-input-chrome` observation for an Antigravity pane:
 * reports visible interactive cards (command/file approval, Question N/M, Workspace Trust)
 * and withdraws on any non-card frame (including unsent composer drafts).
 */
export function antigravityStructuralPromptObservation(
  frame: StructuralObservation,
): { observedAt: string; needsInput: NeedsInput } | null {
  if (frame.state !== "attention" || !ANTIGRAVITY_DIALOG_REASONS.has(frame.reason ?? "")) {
    return null;
  }
  return {
    observedAt: frame.captureStartedAt ?? frame.observedAt,
    needsInput: { count: 1, reason: frame.reason },
  };
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export interface AntigravitySelfReportInput {
  sessionName: string;
  seatNodeId: string;
  readSidecar: (sessionName: string) => { ok: true; data: unknown } | { ok: false; reason?: string };
  sidecarPath?: string;
  /** Live pane/agy PID when known. Explicit null means no live process was found (fail closed). */
  pid?: number | null;
  /** Optional process start timestamp (ps lstart or ISO) to reject pre-launch sidecars. */
  processStartedAt?: string | null;
  /** Optional persisted SeatIdentityVerdict to verify live pane PID and reject mismatches. */
  verdict?: SeatIdentityVerdict | null;
  /** Current registered occupant generation UUID, if known. */
  currentGeneration?: string | null;
  /** Whether a recorded generation was continued only by no-launch adoptions. */
  isOccupantContinuedByAdoption?: (nodeId: string, generation: string) => boolean;
  /** Optional activity store to reconcile dropped PermissionPromptCleared / PermissionPromptConfirmed edges. */
  activityStore?: Pick<AgentActivityStore, "getLatestForNode" | "recordHookEvent"> | null;
  isAlive?: (pid: number) => boolean;
  now?: () => Date;
  freshnessMs?: number;
}

/**
 * Read and verify the Antigravity `statusLine` sidecar as `self-report` rung evidence:
 *  - Verifies live pane PID (and rejects mismatch/session_missing verdicts or dead PIDs)
 *  - Verifies `session_name`, `occupant_generation` (or adoption continuation), `sampled_at` freshness,
 *    and `processStartedAt` when available
 *  - Maps `agent_state` + `tool_confirmation_pending`:
 *      * `authenticating` | `initializing` | `error` -> `activity: "unknown"` (NEVER `idle-at-prompt`)
 *      * `idle` + `!tool_confirmation_pending` -> `activity: "idle-at-prompt", needsInput: { count: 0, reason: null }`
 *      * `idle` + `tool_confirmation_pending` -> `activity: "unknown", needsInput: { count: 1, reason: "permission_prompt" }`
 *      * `working` | `tool_use` | `reviewing` -> `activity: "working"` + `needsInput` from `tool_confirmation_pending`
 *  - Reconciles dropped/timed-out `PermissionPromptCleared` (and rising `PermissionPromptConfirmed`)
 *    edges into `AgentActivityStore` without ever disturbing `elicitation_dialog` (`ask_question`).
 */
export function readAntigravitySelfReportEvidence(
  input: AntigravitySelfReportInput,
): ActivityEvidence | null {
  const isAlive = input.isAlive ?? defaultIsAlive;
  const nowMs = (input.now ?? (() => new Date()))().getTime();
  const freshnessMs = input.freshnessMs ?? FRESHNESS_THRESHOLD_MS;

  // Reject when the caller explicitly found no live process.
  if (input.pid === null) return null;

  // Verify identity verdict when supplied: mismatch or missing session invalidates self-report.
  let verifiedPid: number | undefined = input.pid;
  if (input.verdict && input.verdict.sessionName === input.sessionName) {
    if (
      input.verdict.verdict === "mismatch" ||
      input.verdict.verdict === "pane_missing" ||
      input.verdict.verdict === "binding_absent"
    ) {
      return null;
    }
    if (verifiedPid === undefined && input.verdict.verdict === "verified") {
      verifiedPid = input.verdict.evidence.observedPid ?? input.verdict.evidence.observedPanePid ?? undefined;
    }
  }
  if (verifiedPid !== undefined && !isAlive(verifiedPid)) {
    return null;
  }

  let sidecar: { ok: true; data: unknown } | { ok: false; reason?: string };
  try {
    sidecar = input.readSidecar(input.sessionName);
  } catch {
    return null;
  }
  if (!sidecar.ok) return null;

  const meta = extractAntigravityObservedMetadata(sidecar.data);
  if (!meta || !meta.sampledAt) return null;
  if (meta.sessionName && meta.sessionName !== input.sessionName) return null;

  // Occupant generation verification against OPENRIG_OCCUPANT_GENERATION.
  if (input.currentGeneration) {
    if (!meta.occupantGeneration) return null;
    if (
      meta.occupantGeneration !== input.currentGeneration &&
      input.isOccupantContinuedByAdoption?.(input.seatNodeId, meta.occupantGeneration) !== true
    ) {
      return null;
    }
  }

  const sampledMs = Date.parse(meta.sampledAt);
  if (!Number.isFinite(sampledMs)) return null;
  if (nowMs - sampledMs > freshnessMs) return null;

  if (input.processStartedAt) {
    const startedSec = lstartToMinTs(input.processStartedAt);
    const startedMs = Date.parse(input.processStartedAt);
    const predates = startedSec !== undefined
      ? Math.floor(sampledMs / 1000) < startedSec
      : Number.isFinite(startedMs) && sampledMs < startedMs;
    if (predates) return null;
  }

  // Reconcile dropped/timed-out statusLine edge relays into AgentActivityStore so
  // `rig ps`, `rig send`, and the wake ladder immediately clear stale `needs_input`.
  if (input.activityStore) {
    reconcileAntigravityPermissionEdge({
      activityStore: input.activityStore,
      seatNodeId: input.seatNodeId,
      sessionName: input.sessionName,
      generation: meta.occupantGeneration,
      sampledAt: meta.sampledAt,
      sampledMs,
      toolConfirmationPending: meta.toolConfirmationPending,
      now: input.now,
    });
  }

  const base: Omit<ActivityEvidence, "activity" | "needsInput"> = {
    seatNodeId: input.seatNodeId,
    sessionName: input.sessionName,
    rung: "self-report",
    sourceId: ANTIGRAVITY_SELF_REPORT_SOURCE,
    seq: Math.floor(sampledMs),
    observedAt: meta.sampledAt,
    sourceFile: input.sidecarPath ?? `${input.sessionName}.json`,
  };

  const state = meta.agentState?.toLowerCase() ?? null;
  if (state === "authenticating" || state === "initializing" || state === "error") {
    // authenticating / initializing / error must NEVER read as idle-at-prompt.
    return {
      ...base,
      activity: "unknown",
      ...(meta.toolConfirmationPending
        ? { needsInput: { count: 1, reason: "permission_prompt" } }
        : {}),
    };
  }

  if (state === "idle") {
    if (meta.toolConfirmationPending) {
      return {
        ...base,
        activity: "unknown",
        needsInput: { count: 1, reason: "permission_prompt" },
      };
    }
    return {
      ...base,
      activity: "idle-at-prompt",
      needsInput: { count: 0, reason: null },
    };
  }

  if (state === "working" || state === "tool_use" || state === "reviewing") {
    return {
      ...base,
      activity: "working",
      needsInput: meta.toolConfirmationPending
        ? { count: 1, reason: "permission_prompt" }
        : { count: 0, reason: null },
    };
  }

  if (meta.toolConfirmationPending) {
    return {
      ...base,
      activity: "unknown",
      needsInput: { count: 1, reason: "permission_prompt" },
    };
  }

  return null;
}

function reconcileAntigravityPermissionEdge(input: {
  activityStore: Pick<AgentActivityStore, "getLatestForNode" | "recordHookEvent">;
  seatNodeId: string;
  sessionName: string;
  generation: string | null;
  sampledAt: string;
  sampledMs: number;
  toolConfirmationPending: boolean;
  now?: () => Date;
}): void {
  try {
    const latest = input.activityStore.getLatestForNode({
      nodeId: input.seatNodeId,
      sessionName: input.sessionName,
      ...(input.now ? { now: input.now() } : {}),
    });
    if (latest?.reason === "generation_mismatch") return;
    const latestAt = latest ? Date.parse(latest.eventAt ?? latest.sampledAt) : NaN;

    // Falling edge dropped: latest hook is PermissionPromptConfirmed, sidecar is strictly newer
    // and reports tool_confirmation_pending === false. Never touches Notification(elicitation_dialog).
    if (
      !input.toolConfirmationPending &&
      latest?.rawEvent === "PermissionPromptConfirmed" &&
      Number.isFinite(latestAt) &&
      input.sampledMs > latestAt
    ) {
      input.activityStore.recordHookEvent({
        runtime: ANTIGRAVITY_RUNTIME,
        nodeId: input.seatNodeId,
        sessionName: input.sessionName,
        generation: input.generation ?? latest.generation ?? null,
        hookEvent: "PermissionPromptCleared",
        subtype: "statusline_reconciled",
        occurredAt: input.sampledAt,
      });
      return;
    }

    // Rising edge dropped: sidecar reports tool_confirmation_pending === true and is strictly
    // newer than the latest hook (and latest hook is not already a prompt/elicitation).
    if (
      input.toolConfirmationPending &&
      latest?.rawEvent !== "PermissionPromptConfirmed" &&
      !(latest?.rawEvent === "Notification" && latest.rawSubtype === "elicitation_dialog") &&
      (!latest || !Number.isFinite(latestAt) || input.sampledMs > latestAt)
    ) {
      input.activityStore.recordHookEvent({
        runtime: ANTIGRAVITY_RUNTIME,
        nodeId: input.seatNodeId,
        sessionName: input.sessionName,
        generation: input.generation ?? latest?.generation ?? null,
        hookEvent: "PermissionPromptConfirmed",
        subtype: "statusline_reconciled",
        occurredAt: input.sampledAt,
      });
    }
  } catch {
    // Best-effort reconciliation never breaks self-report reading.
  }
}

/**
 * Detect a cross-runtime hook posted into an Antigravity seat by a nested Claude Code
 * helper (which inherits OPENRIG_RUNTIME=antigravity but carries CLAUDE_PROJECT_DIR and
 * a `<sessionId>.jsonl` Claude transcript path).
 */
export function isAntigravityCrossRuntimeHook(body: Record<string, unknown>): boolean {
  if (body.runtime !== ANTIGRAVITY_RUNTIME) return false;
  if (body.claudeHook === true) return true;
  if (
    body.transcriptPathPresent === true &&
    typeof body.transcriptPath === "string" &&
    typeof body.sessionId === "string" &&
    body.transcriptPath.split(/[\\/]/).pop() === `${body.sessionId}.jsonl`
  ) {
    return true;
  }
  return false;
}

/**
 * Handle `eventFamily === "session_identity"` for an Antigravity seat in `/api/activity/hooks`.
 * Enforces runtime match, session match, cross-runtime filtering, occupant-generation gate,
 * and strict UUID validation before persisting `antigravity_id`.
 */
export function handleAntigravitySessionIdentity(input: {
  c: Context;
  body: Record<string, unknown>;
  sessionId: string;
  sessionName: string;
  runtime: string | null;
  resolved: {
    sessionId: string;
    rigId: string;
    nodeId: string;
    sessionName: string;
    runtime: string | null;
  };
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
}): Response {
  const { c, body, sessionId, sessionName, runtime, resolved, sessionRegistry, eventBus } = input;
  if (sessionName !== resolved.sessionName) {
    return c.json(
      { ok: false, code: "session_not_found", tokenPersisted: false, error: "Session identity does not match the managed seat." },
      404,
    );
  }
  if (runtime !== ANTIGRAVITY_RUNTIME || resolved.runtime !== ANTIGRAVITY_RUNTIME) {
    return c.json(
      { ok: false, code: "runtime_mismatch", tokenPersisted: false, error: "Session identity runtime does not match the managed seat." },
      409,
    );
  }
  if (isAntigravityCrossRuntimeHook(body)) {
    return c.json({
      ok: true,
      sessionId,
      provenance: "hook",
      tokenPersisted: false,
      code: "transcript_not_this_session",
      detail: "This report belongs to another runtime started inside the Antigravity seat, so the seat keeps its resume target.",
    });
  }

  const generation = typeof body.generation === "string" && body.generation.trim().length > 0 ? body.generation.trim() : null;
  if (generation) {
    let generationMismatch = false;
    let uncommitted = false;
    try {
      const current = sessionRegistry.currentOccupantTenure(resolved.nodeId);
      const registered = sessionRegistry.isOccupantGenerationRegistered(resolved.nodeId, generation);
      if (registered) {
        generationMismatch =
          (current === null || current.generationUuid !== generation) &&
          !sessionRegistry.isOccupantContinuedByAdoption(resolved.nodeId, generation);
      } else if (current !== null || sessionRegistry.isOccupantGenerationUnknown(resolved.nodeId)) {
        uncommitted = true;
      }
    } catch {
      // Unreadable ledger is not proof of mismatch.
    }
    if (generationMismatch) {
      return c.json(
        {
          ok: false,
          code: "generation_mismatch",
          tokenPersisted: false,
          error: "Antigravity session identity ignored: emitter is an earlier occupant of this seat.",
        },
        409,
      );
    }
    if (uncommitted) {
      return c.json({
        ok: true,
        sessionId,
        provenance: "hook",
        tokenPersisted: false,
        code: "generation_uncommitted",
        detail: "This Antigravity occupant generation is not registered for the seat yet, so the seat keeps its resume target.",
      });
    }
  }

  const validation = validateResumeToken(ANTIGRAVITY_RUNTIME, sessionId);
  const tokenPersisted =
    validation.ok &&
    (sessionRegistry.updateResumeToken(resolved.sessionId, validation.resumeType, validation.token, "hook") ||
      sessionRegistry.resumeTokenMatches(resolved.sessionId, validation.resumeType, validation.token));

  eventBus.emit({
    type: "agent.session_identity",
    rigId: resolved.rigId,
    nodeId: resolved.nodeId,
    sessionName: resolved.sessionName,
    runtime: ANTIGRAVITY_RUNTIME,
    sessionId,
    provenance: "hook",
  });

  return c.json({ ok: true, sessionId, provenance: "hook", tokenPersisted });
}
