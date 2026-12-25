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
import { nearestAntigravityIn, type AntigravityProcessIdentity } from "../adapters/antigravity-process-proof.js";
import { hookPidOf, launchFenceVerdict } from "./claude-launch-fence.js";
import { listNativeProcessesOrThrow, type NativeProcessLister } from "./native-process-lineage.js";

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
 * `self-report` outranks `lifecycle-hooks`, but a statusLine sample is a snapshot: once a newer hook boundary
 * (PreInvocation, PostToolUse, Stop, ...) has said what the turn did next, the older sample no longer describes the
 * seat. It stays superseded even after that hook ages out, until a strictly newer sample arrives.
 */
export function antigravityHookSupersedesSelfReport(
  seatRuntime: string | null | undefined,
  hookActivity: ActivityEvidence | null,
  selfReport: ActivityEvidence,
): boolean {
  if (seatRuntime !== ANTIGRAVITY_RUNTIME || selfReport.rung !== "self-report" || !hookActivity) return false;
  const hookAt = Date.parse(hookActivity.observedAt);
  const selfAt = Date.parse(selfReport.observedAt);
  return Number.isFinite(hookAt) && !(selfAt > hookAt);
}

/** The payloads of a seat's activity events, newest first. */
type ActivityHistory = Pick<AgentActivityStore, "db">;

/** How many of a seat's newest hook records a search for an open question reads at most. */
const QUESTION_SEARCH_LIMIT = 2_000;

/**
 * What a recorded hook says about an `ask_question`: it was asked, or it is over (answered, or its turn ended or gave way
 * to another one). Null for everything else: other tools and permission prompts run beside an open question.
 */
function questionBoundary(rawEvent: string | null | undefined, rawSubtype: string | null | undefined): "asked" | "over" | null {
  if (rawEvent === "Notification" && rawSubtype === "elicitation_dialog") return "asked";
  if (rawEvent === "active" && rawSubtype === "ask_question") return "over";
  return rawEvent === "Stop" || rawEvent === "UserPromptSubmit" || rawEvent === "SessionStart" || rawEvent === "SessionEnd" ? "over" : null;
}

/**
 * `ask_question` is a wait of its own, but a hook record holds one state, so a later tool or a cleared permission prompt
 * replaces it. When the hook just recorded leaves a question open that nobody has answered, the question must be raised
 * again: returns that hook, or null. A confirmed permission prompt already holds the seat's attention.
 */
export function antigravityOpenQuestionAfter(
  store: ActivityHistory,
  recorded: { nodeId: string; sessionName: string; generation: string | null; occurredAt: string; rawEvent?: string | null; rawSubtype?: string | null },
): AntigravityHookEdge | null {
  const { nodeId, sessionName, generation, occurredAt, rawEvent, rawSubtype } = recorded;
  if (rawEvent === "PermissionPromptConfirmed" || questionBoundary(rawEvent, rawSubtype)) return null;
  const rows = store.db.prepare(
    "SELECT payload FROM events WHERE node_id = ? AND type = 'agent.activity' ORDER BY seq DESC LIMIT ?",
  ).iterate(nodeId, QUESTION_SEARCH_LIMIT) as IterableIterator<{ payload: string }>;
  let latest: "asked" | "over" | null = null;
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as { sessionName?: string; activity?: AgentActivity };
    if (payload.sessionName !== sessionName || (payload.activity?.generation ?? null) !== generation) continue;
    latest = questionBoundary(payload.activity?.rawEvent, payload.activity?.rawSubtype);
    if (latest) break;
  }
  return latest === "asked"
    ? { runtime: ANTIGRAVITY_RUNTIME, nodeId, sessionName, generation, occurredAt, hookEvent: "Notification", subtype: "elicitation_dialog" }
    : null;
}

/** A hook OpenRig records for a seat because its relay was lost, published exactly as an ingested one is. */
export interface AntigravityHookEdge {
  runtime: typeof ANTIGRAVITY_RUNTIME;
  nodeId: string;
  sessionName: string;
  generation: string | null;
  hookEvent: "PermissionPromptConfirmed" | "PermissionPromptCleared" | "Notification";
  subtype: string;
  occurredAt: string;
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
  /** The seat's `agy` as the shared foreground proof observed it for this session. Null: unproven, so nothing is reported. */
  process: AntigravityProcessIdentity | null;
  /** The persisted pane-identity verdict. It can only refuse: "unconfirmed" or a missing verdict is never proof. */
  verdict?: SeatIdentityVerdict | null;
  /** Current registered occupant generation UUID; without one, no sample's owner can be verified. */
  currentGeneration: string | null;
  /** Whether a recorded generation was continued only by no-launch adoptions. */
  isOccupantContinuedByAdoption?: (nodeId: string, generation: string) => boolean;
  /** Reads the latest hook, to find permission edges whose relay was dropped. */
  activityStore?: Pick<AgentActivityStore, "getLatestForNode" | "db"> | null;
  /** Records a reconciled edge and feeds it to the oracle: the same ordered path an ingested hook takes. */
  publishHookEdge?: (edge: AntigravityHookEdge) => void;
  isAlive?: (pid: number) => boolean;
  now?: () => Date;
  freshnessMs?: number;
}

/**
 * Read and verify the Antigravity `statusLine` sidecar as `self-report` rung evidence:
 *  - Requires a proven live `agy` (PID and start time) that is still alive, and refuses a contradicting verdict
 *  - Requires a sample from that process, by this session's current occupant (or its adoption continuation), still fresh
 *  - Maps `agent_state` + `tool_confirmation_pending`:
 *      * `authenticating` | `initializing` | `error` -> `activity: "unknown"` (NEVER `idle-at-prompt`)
 *      * `idle` + `!tool_confirmation_pending` -> `activity: "idle-at-prompt", needsInput: { count: 0, reason: null }`
 *      * `idle` + `tool_confirmation_pending` -> `activity: "unknown", needsInput: { count: 1, reason: "permission_prompt" }`
 *      * `working` | `tool_use` | `reviewing` -> `activity: "working"` + `needsInput` from `tool_confirmation_pending`
 *  - Reconciles dropped/timed-out `PermissionPromptCleared` (and rising `PermissionPromptConfirmed`)
 *    edges through the ingested-hook path without ever disturbing `elicitation_dialog` (`ask_question`).
 */
export function readAntigravitySelfReportEvidence(
  input: AntigravitySelfReportInput,
): ActivityEvidence | null {
  const isAlive = input.isAlive ?? defaultIsAlive;
  const nowMs = (input.now ?? (() => new Date()))().getTime();
  const freshnessMs = input.freshnessMs ?? FRESHNESS_THRESHOLD_MS;

  const proven = input.process;
  if (!proven || !input.currentGeneration) return null;
  const startedSec = lstartToMinTs(proven.startedAt);
  const startedMs = Date.parse(proven.startedAt);
  if (startedSec === undefined && !Number.isFinite(startedMs)) return null;
  if (input.verdict && input.verdict.sessionName === input.sessionName
    && ["mismatch", "pane_missing", "binding_absent"].includes(input.verdict.verdict)) return null;
  if (!isAlive(proven.pid)) return null;

  let sidecar: { ok: true; data: unknown } | { ok: false; reason?: string };
  try {
    sidecar = input.readSidecar(input.sessionName);
  } catch {
    return null;
  }
  if (!sidecar.ok) return null;

  const meta = extractAntigravityObservedMetadata(sidecar.data);
  if (!meta || !meta.sampledAt) return null;
  // Verified ownership: the sample names this session and the seat's current occupant.
  if (meta.sessionName !== input.sessionName || !meta.occupantGeneration) return null;
  if (
    meta.occupantGeneration !== input.currentGeneration &&
    input.isOccupantContinuedByAdoption?.(input.seatNodeId, meta.occupantGeneration) !== true
  ) {
    return null;
  }

  const sampledMs = Date.parse(meta.sampledAt);
  if (!Number.isFinite(sampledMs)) return null;
  if (nowMs - sampledMs > freshnessMs) return null;

  const predates = startedSec !== undefined ? Math.floor(sampledMs / 1000) < startedSec : sampledMs < startedMs;
  if (predates) return null;

  // A dropped/timed-out statusLine edge relay leaves both the hook record (`rig ps`, `rig send`, the wake ladder) and
  // the oracle's lifecycle evidence stale, so the missing edge is published to both.
  if (input.activityStore && input.publishHookEdge) {
    reconcileAntigravityPermissionEdge({
      activityStore: input.activityStore,
      publish: input.publishHookEdge,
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
  activityStore: Pick<AgentActivityStore, "getLatestForNode" | "db">;
  publish: (edge: AntigravityHookEdge) => void;
  seatNodeId: string;
  sessionName: string;
  generation: string;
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
    const edge = {
      runtime: ANTIGRAVITY_RUNTIME,
      nodeId: input.seatNodeId,
      sessionName: input.sessionName,
      generation: input.generation,
      occurredAt: input.sampledAt,
    };

    // Falling edge dropped: latest hook is PermissionPromptConfirmed, sidecar is strictly newer
    // and reports tool_confirmation_pending === false. Never touches Notification(elicitation_dialog).
    if (
      !input.toolConfirmationPending &&
      latest?.rawEvent === "PermissionPromptConfirmed" &&
      Number.isFinite(latestAt) &&
      input.sampledMs > latestAt
    ) {
      input.publish({ ...edge, hookEvent: "PermissionPromptCleared", subtype: "statusline_reconciled" });
      const question = antigravityOpenQuestionAfter(input.activityStore, { ...edge, rawEvent: "PermissionPromptCleared" });
      if (question) input.publish(question);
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
      input.publish({ ...edge, hookEvent: "PermissionPromptConfirmed", subtype: "statusline_reconciled" });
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

const FENCE_DETAILS: Record<Exclude<ReturnType<typeof launchFenceVerdict>, { ok: true }>["code"] | "fence_unreadable", string> = {
  fence_pending: "This seat's Antigravity is being relaunched in place; its new process isn't published yet, so the seat keeps its resume target.",
  fence_unobserved: "The process table couldn't show which Antigravity ran this hook, so the seat keeps its resume target.",
  unproven_process: "This hook named no process, so it can't be tied to the seat's current Antigravity launch.",
  retired_process: "This hook's Antigravity isn't the seat's current launch (an earlier process of the same occupant).",
  fence_unreadable: "The seat's launch fence couldn't be read, so the seat keeps its resume target.",
};

/**
 * An in-place restart keeps the occupant generation, so only the launch fence tells a delayed hook of the stopped
 * process from the replacement's own. Null when the seat is unfenced or the hook's nearest `agy` is the published one.
 */
async function antigravityFenceRefusal(
  sessionRegistry: SessionRegistry,
  nodeId: string,
  body: Record<string, unknown>,
  listProcesses: NativeProcessLister = listNativeProcessesOrThrow,
): Promise<{ code: keyof typeof FENCE_DETAILS; retry: boolean; detail: string } | null> {
  const refuse = (code: keyof typeof FENCE_DETAILS, retry: boolean) => ({ code, retry, detail: FENCE_DETAILS[code] });
  try {
    if (!sessionRegistry.launchFence(nodeId)) return null;
    const hookPid = hookPidOf(body);
    let nearest: AntigravityProcessIdentity | null | undefined;
    if (hookPid !== null) {
      try { nearest = nearestAntigravityIn(await listProcesses(), hookPid); } catch { nearest = undefined; }
    }
    // The fence is read again after the await: a restart that began meanwhile refuses this hook.
    const verdict = launchFenceVerdict(sessionRegistry.launchFence(nodeId), hookPid, nearest);
    return verdict.ok ? null : refuse(verdict.code, verdict.retry);
  } catch {
    return refuse("fence_unreadable", true);
  }
}

/**
 * Handle `eventFamily === "session_identity"` for an Antigravity seat in `/api/activity/hooks`.
 * Enforces runtime match, session match, cross-runtime filtering, the launch fence, the occupant-generation gate,
 * and strict UUID validation before persisting `antigravity_id`.
 */
export async function handleAntigravitySessionIdentity(input: {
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
  listProcesses?: NativeProcessLister;
}): Promise<Response> {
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

  const fenced = await antigravityFenceRefusal(sessionRegistry, resolved.nodeId, body, input.listProcesses);
  if (fenced) {
    return c.json({ ok: true, sessionId, provenance: "hook", tokenPersisted: false, code: fenced.code, retry: fenced.retry, detail: fenced.detail });
  }

  // Synchronous from here to the write, so nothing can fence the seat or replace its occupant in between.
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
