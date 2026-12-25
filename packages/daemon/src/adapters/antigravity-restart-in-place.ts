// Antigravity (agy) in-place restart: stop `agy` in the seat's bound pane and resume the
// exact same conversation UUID in place with mandatory `--agent`, fail-closed conversation DB
// + workspace pre-checks, strict idle/no-prompt/no-draft gate, launch fence, and PID/UUID/idle
// verification. Mirrors `ClaudeInPlaceRestart` without modifying SQLite schema.

import { createHash } from "node:crypto";
import type BetterSqlite3 from "better-sqlite3";
import type { ArbitratedSeatState } from "../domain/activity-taxonomy.js";
import type { EventBus } from "../domain/event-bus.js";
import type { ClaudeLaunchFenceSnapshot, SessionRegistry } from "../domain/session-registry.js";
import type { HarnessLaunchResult, NodeBinding } from "../domain/runtime-adapter.js";
import type { PersistedEvent, RigEvent } from "../domain/types.js";
import type { AppliedLaunchObservation } from "../domain/permission-drift.js";
import { FRESHNESS_THRESHOLD_MS } from "../domain/context-usage-store.js";
import { AppliedLaunchObservationStore } from "../domain/applied-launch-observation-store.js";
import { listNativeProcessesOrThrow, type NativeProcessLister, type NativeProcessRow } from "../domain/native-process-lineage.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { terminatePaneInPlace, waitPaneDead, type PaneCutoverTiming } from "../domain/pane-cutover.js";
import {
  descendants,
  executableBase,
  isStagedLaunchScript,
  latestRestartStartedSeq,
  observeAfterStop,
  RESTART_FINISHED,
  RESTART_STARTED,
  restartHistory,
  whileRestartInFlight,
  type InPlaceRestartTmux,
  type LastRestart,
} from "../domain/seat-restart-in-place.js";
import { shellQuote } from "./shell-quote.js";
import {
  ANTIGRAVITY_RESUME_TYPE,
  ANTIGRAVITY_RUNTIME,
  findAntigravityProcessInPane,
  isValidAntigravityUuid,
  verifyAntigravitySidecarForProcess,
  type AntigravitySidecar,
  type AntigravitySidecarVerification,
} from "./antigravity-launch.js";
import { verifyAntigravityResumeTarget } from "./antigravity-resume.js";
import { classifyAntigravityPaneActivity } from "./antigravity-pane-classifier.js";
import {
  proveAntigravityPaneProcess,
  sameAntigravityProcess,
  selectForegroundAntigravityProcess,
  type AntigravityProcessRejection,
} from "./antigravity-process-proof.js";

export interface PreparedAntigravityRestart {
  command: string;
  core: string;
  agentName: string;
  settingsPath: string;
  appliedLaunch: AppliedLaunchObservation;
  warnings: string[];
}

export interface InPlaceAntigravityLauncher {
  prepareRestart(
    binding: NodeBinding,
    opts: { conversationId: string; preview?: boolean; /** The shell that will run the relaunch; the pane's foreground is still `agy`. */ launchShell?: string },
  ): Promise<({ ok: true } & PreparedAntigravityRestart) | { ok: false; error: string }>;
  sendRestartCommand(
    binding: NodeBinding,
    command: string,
    opts: { conversationId: string; appliedLaunch: AppliedLaunchObservation; warnings?: string[] },
  ): Promise<HarnessLaunchResult>;
  verifyRestartInPane(
    binding: NodeBinding,
    opts: { conversationId: string; appliedLaunch: AppliedLaunchObservation; warnings?: string[] },
  ): Promise<HarnessLaunchResult>;
  readSidecar(sessionName: string): AntigravitySidecar | null;
  readonly homeDir?: string;
}

export interface AntigravityRestartDeps {
  db: BetterSqlite3.Database;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmux: InPlaceRestartTmux & {
    capturePaneContent(target: string, lines?: number): Promise<string | null>;
  };
  antigravity: InPlaceAntigravityLauncher;
  activity?: { getSeatState(nodeId: string): ArbitratedSeatState | null } | null;
  listProcesses?: NativeProcessLister;
  timing?: Partial<PaneCutoverTiming>;
  now?: () => Date;
  daemonStartedAt?: Date;
  homeDir?: string;
}

export interface AntigravityRestartTarget {
  seat: { rigId: string; rigName: string; logicalId: string; nodeId: string };
  sessionId: string;
  sessionName: string;
  saved: {
    model: string | null;
    effort: string | null;
    effortSource?: "seat_choice" | "authored" | "runtime_default";
    posture: string | null;
  };
  binding: NodeBinding;
}

export type AntigravityRestartRefusalCode =
  | "pane_unverified"
  | "pane_shape_unknown"
  | "resume_binding_unverified"
  | "resume_target_unverified"
  | "restart_in_progress"
  | "relaunch_unavailable"
  | "tmux_probe_failed"
  | "plan_required"
  | "plan_changed"
  | "not_idle";

export interface AntigravityRestartRefusal {
  ok: false;
  code: AntigravityRestartRefusalCode;
  message: string;
  guidance?: string;
  detail?: unknown;
  plan?: AntigravityRestartReport;
}

export type AntigravityRestartOutcome = "restarted" | "not_started" | "incomplete" | "native_unknown";

type PaneShape = "shell_backed" | "direct_native";

export interface AntigravityRestartReport {
  ok: true;
  runtime: "antigravity";
  planOnly: boolean;
  outcome?: AntigravityRestartOutcome;
  message: string;
  fingerprint: string;
  seat: AntigravityRestartTarget["seat"];
  sessionName: string;
  pane: string;
  paneShape: PaneShape;
  conversation: {
    requested: string;
    dbPath: string;
    workspacePaths: string[];
    observed?: string | null;
  };
  process: { pid: number; startedAt: string | null };
  launch: {
    cwd: string;
    agentName: string;
    settingsPath: string;
    model: string | null;
    effort: string | null;
    permissionMode: string | null;
    launchPosture: string | null;
    wrapper: string[] | null;
  };
  activity: { state: "working" | "needs_input" | "idle" | "unknown"; needsInput: number | null; detail: string };
  paneCheck: { state: string; reason: string; evidence: string | null };
  childProcesses: Array<{ pid: number; name: string }>;
  oldProcess: { pid: number; startedAt: string | null };
  newProcess?: { pid: number; startedAt: string | null };
  paneHeld?: { option: "remain-on-exit"; value: "on"; previous: string | null; detail: string };
  stop?: { path: "graceful" | "forced"; detail: string };
  observedAfterStop?: {
    pane: "present" | "gone" | "unknown";
    process: "running" | "partial" | "exited" | "unknown";
    detail: string;
  };
  staleRestart?: { startedAt: string; oldPid: number | null; pane: string | null; detail: string };
  lastRestart?: LastRestart;
  remainingStep?: string;
  recoveryCommand?: string;
  couldNotSee: string[];
  notVerified: string[];
  warnings: string[];
}

export type AntigravityRestartVerifyResult =
  | {
      ok: true;
      runtime: "antigravity";
      seat: AntigravityRestartTarget["seat"];
      message: string;
      cutover: { state: "verified" | "not_in_pane" | "seat_restarted_since" | "unknown"; detail: string };
      conversation: {
        requested: string;
        stored: string | null;
        observed: string | null;
        state: "same" | "unproven";
        detail: string;
      };
    }
  | { ok: false; code: "no_restart_recorded" | "restart_not_completed"; message: string };

const NOT_VERIFIED = [
  "Whether agy flushed every in-flight state change before exiting (SIGTERM, then SIGKILL after the timeout).",
];

const FENCE_PENDING_STEP =
  "Until OpenRig next launches Antigravity in this seat, its launch fence stays pending. Relaunching the seat through OpenRig lifts it.";

/** Everything that says whether `agy` may be stopped now: the arbitrated activity, the screen, and its own report. */
interface IdleEvidence {
  activity: AntigravityRestartReport["activity"];
  paneCheck: AntigravityRestartReport["paneCheck"];
  sidecar: AntigravitySidecar | null;
  sidecarCheck: AntigravitySidecarVerification;
}

interface ObservedAntigravity {
  report: AntigravityRestartReport;
  agyProcess: NativeProcessRow & { startedAt: string };
  chain: NativeProcessRow[];
  panePid: number;
  priorRemainOnExit: string | null;
  launchShell: string;
  idle: IdleEvidence;
}

const PROCESS_REJECTIONS: Record<AntigravityProcessRejection, string> = {
  pane_root_missing: "The pane's root process isn't in the process table.",
  no_agy_process: "No live agy process was found in the seat's bound pane.",
  agy_not_foreground: "agy is running in the background of the seat's bound pane, not in its foreground.",
  agy_suspended: "agy is suspended in the seat's bound pane.",
  ambiguous_agy_processes: "More than one foreground agy process is running in the seat's bound pane.",
  agy_start_time_unreadable: "The agy process's start time could not be read, so its identity can't be proven.",
};

interface RestartProgress {
  stage: string;
  paneHeld: AntigravityRestartReport["paneHeld"];
  fence?: ClaudeLaunchFenceSnapshot | null;
}

export class AntigravityInPlaceRestart {
  private readonly timing: PaneCutoverTiming;
  private readonly listProcesses: NativeProcessLister;
  private readonly now: () => Date;
  private readonly daemonStartedAt: Date;

  constructor(private readonly deps: AntigravityRestartDeps) {
    this.timing = {
      pollMs: deps.timing?.pollMs ?? 100,
      timeoutMs: deps.timing?.timeoutMs ?? 5_000,
      sleep: deps.timing?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    };
    this.listProcesses = deps.listProcesses ?? listNativeProcessesOrThrow;
    this.now = deps.now ?? (() => new Date());
    this.daemonStartedAt = deps.daemonStartedAt ?? new Date(Date.now() - process.uptime() * 1000);
  }

  latestStartedSeq(nodeId: string): number {
    return latestRestartStartedSeq(this.deps.db, nodeId);
  }

  async plan(target: AntigravityRestartTarget): Promise<AntigravityRestartReport | AntigravityRestartRefusal> {
    const observed = await this.observe(target, null);
    if ("code" in observed) return observed;
    return {
      ...observed.report,
      planOnly: true,
      message: "Preview only: nothing was stopped or restarted.",
    };
  }

  async execute(
    target: AntigravityRestartTarget,
    input: {
      reason: string;
      operator: string | null;
      seenStartedSeq: number;
      fingerprint: string | null;
    },
  ): Promise<AntigravityRestartReport | AntigravityRestartRefusal> {
    const observed = await this.observe(target, input.seenStartedSeq);
    if ("code" in observed) return observed;
    const { report } = observed;

    if (!input.fingerprint) {
      return {
        ok: false,
        code: "plan_required",
        plan: { ...report, planOnly: true, message: "The plan a restart would run." },
        message: "An Antigravity seat's in-place restart requires the fingerprint of the plan shown; nothing was stopped.",
        guidance: "Run rig seat restart <seat> --keep-conversation --plan first or let the CLI supply the fingerprint.",
      };
    }
    if (report.fingerprint !== input.fingerprint) {
      return {
        ok: false,
        code: "plan_changed",
        plan: { ...report, planOnly: true, message: "The plan now." },
        message: "The Antigravity seat changed since its plan was shown (process, pane, conversation, or launch settings); nothing was stopped.",
        guidance: "Review the updated plan and retry if still desired.",
      };
    }

    // Strict idle / no-prompt / no-draft check before stopping anything.
    const idleRefusal = this.checkIdleForCutover(observed.idle);
    if (idleRefusal) {
      return {
        ok: false,
        code: "not_idle",
        plan: { ...report, planOnly: true, message: "The plan now." },
        detail: {
          activity: report.activity,
          paneCheck: report.paneCheck,
          sidecarIdleVerified: observed.idle.sidecarCheck.ready,
        },
        message: `${idleRefusal}; nothing was stopped.`,
      };
    }

    // Fail-closed conversation DB + workspace re-verification immediately prior to stop.
    const precheck = verifyAntigravityResumeTarget({
      conversationId: report.conversation.requested,
      cwd: target.binding.cwd,
      homeDir: this.deps.homeDir ?? this.deps.antigravity.homeDir,
    });
    if (!precheck.ok) {
      return {
        ok: false,
        code: "resume_target_unverified",
        detail: { code: precheck.code, recovery: precheck.recovery },
        message: `${precheck.message} Nothing was stopped.`,
      };
    }

    const { seat, sessionName } = target;
    return whileRestartInFlight(seat.nodeId, async () => {
      this.persist({
        type: RESTART_STARTED,
        runtime: ANTIGRAVITY_RUNTIME,
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        logicalId: seat.logicalId,
        sessionName,
        pane: report.pane,
        paneShape: report.paneShape,
        oldPid: observed.agyProcess.pid,
        oldStartedAt: observed.agyProcess.startedAt ?? null,
        conversationId: report.conversation.requested,
        fingerprint: report.fingerprint,
        reason: input.reason.trim(),
        operator: input.operator,
      });

      const progress: RestartProgress = { stage: "prepare", paneHeld: undefined };
      let result: AntigravityRestartReport;
      try {
        result = await this.restart(target, observed, progress);
        if (result.outcome === "not_started") {
          if (progress.fence !== undefined) {
            this.deps.sessionRegistry.restoreLaunchFence(seat.nodeId, progress.fence);
          }
          const { recoveryCommand: _omit, ...rest } = result;
          result = rest;
        }
      } catch (error) {
        result = {
          ...report,
          planOnly: false,
          outcome: "native_unknown",
          remainingStep: `Check the pane (rig capture ${sessionName}) before resuming manually; nothing was retried.`,
          ...(progress.paneHeld ? { paneHeld: progress.paneHeld } : {}),
          couldNotSee: [
            ...report.couldNotSee,
            `what happened after an error during ${progress.stage}: ${error instanceof Error ? error.message : String(error)}`,
          ],
          message: `The Antigravity restart stopped with an error during ${progress.stage}; the seat's state was not observed afterwards.`,
        };
      }

      if ((result.outcome === "incomplete" || result.outcome === "native_unknown") && progress.fence !== undefined) {
        let fence: ReturnType<SessionRegistry["launchFence"]> = null;
        try { fence = this.deps.sessionRegistry.launchFence(seat.nodeId); } catch { /* ignore */ }
        if (fence?.state === "pending") {
          result = {
            ...result,
            remainingStep: [result.remainingStep, FENCE_PENDING_STEP].filter(Boolean).join(" "),
          };
        }
      }

      this.persist({
        type: RESTART_FINISHED,
        runtime: ANTIGRAVITY_RUNTIME,
        sessionId: target.sessionId,
        rigId: seat.rigId,
        nodeId: seat.nodeId,
        logicalId: seat.logicalId,
        sessionName,
        outcome: result.outcome as "restarted" | "not_started" | "incomplete" | "native_unknown",
        newPid: result.newProcess?.pid ?? null,
        newStartedAt: result.newProcess?.startedAt ?? null,
        conversationId: report.conversation.requested,
        agentName: report.launch.agentName,
        paneHeld: Boolean(result.paneHeld),
        finishedAt: this.now().toISOString(),
      });

      return result;
    });
  }

  async verify(target: AntigravityRestartTarget): Promise<AntigravityRestartVerifyResult> {
    const rows = this.deps.db
      .prepare("SELECT type, payload FROM events WHERE node_id = ? AND type IN (?, ?) ORDER BY seq DESC LIMIT 1")
      .all(target.seat.nodeId, RESTART_STARTED, RESTART_FINISHED) as Array<{ type: string; payload: string }>;
    const latest = rows[0];
    if (!latest) {
      return { ok: false, code: "no_restart_recorded", message: "This seat has no recorded in-place restart to verify." };
    }
    if (latest.type === RESTART_STARTED) {
      return { ok: false, code: "restart_not_completed", message: "The latest in-place restart of this seat has not finished." };
    }
    const finished = JSON.parse(latest.payload) as Extract<
      RigEvent,
      { type: "seat.restart_in_place_finished"; runtime: "antigravity" }
    >;
    if (finished.runtime !== ANTIGRAVITY_RUNTIME || finished.outcome !== "restarted") {
      return {
        ok: false,
        code: "restart_not_completed",
        message: `The latest in-place restart ended ${finished.outcome}; there is nothing to verify.`,
      };
    }

    const procs = await Promise.resolve().then(() => this.listProcesses()).catch(() => [] as NativeProcessRow[]);
    const panePid = target.binding.tmuxPane
      ? await this.deps.tmux.getPanePid(target.binding.tmuxPane).catch(() => null)
      : null;
    const matched = procs.find(
      (candidate) => candidate.pid === finished.newPid && (candidate.startedAt ?? null) === finished.newStartedAt,
    );
    const paneProc = panePid !== null ? findAntigravityProcessInPane(procs, panePid) : undefined;
    const inPane = Boolean(matched && paneProc && paneProc.pid === matched.pid);

    const cutover = procs.length === 0
      ? { state: "unknown" as const, detail: "Process table could not be read." }
      : matched && panePid === null
        ? { state: "unknown" as const, detail: `Process ${finished.newPid} is still running, but pane PID could not be read.` }
        : !matched
          ? { state: "seat_restarted_since" as const, detail: "The replacement agy process is no longer running." }
          : inPane
            ? { state: "verified" as const, detail: `Process ${finished.newPid} is still the bound pane's agy process.` }
            : { state: "not_in_pane" as const, detail: `Process ${finished.newPid} is running, but not as the bound pane's agy process.` };

    const stored = this.readStoredConversationId(target.sessionId);
    const sidecar = this.deps.antigravity.readSidecar(target.sessionName);
    const observedId = (sidecar?.conversation_id ?? sidecar?.session_id ?? null)?.trim() || null;
    const verifiedConv =
      stored === finished.conversationId &&
      observedId === finished.conversationId;

    const conversation = verifiedConv
      ? {
          requested: finished.conversationId,
          stored,
          observed: observedId,
          state: "same" as const,
          detail: "Stored resume token and live statusLine sidecar both report the requested conversation UUID.",
        }
      : {
          requested: finished.conversationId,
          stored,
          observed: observedId,
          state: "unproven" as const,
          detail: `Expected conversation ${finished.conversationId}; stored=${stored ?? "none"}, sidecar=${observedId ?? "none"}.`,
        };

    return {
      ok: true,
      runtime: ANTIGRAVITY_RUNTIME,
      seat: target.seat,
      cutover,
      conversation,
      message: cutover.state === "verified" && conversation.state === "same"
        ? "The restarted Antigravity process is still running in the bound pane on the requested conversation."
        : "The Antigravity restart verification did not hold; see cutover and conversation details.",
    };
  }

  /** Null only when the seat is proven idle twice over: an empty, readable composer AND a verified matching idle sidecar. */
  private checkIdleForCutover({ activity, paneCheck, sidecar, sidecarCheck }: IdleEvidence): string | null {
    if (activity.state === "needs_input" || (activity.needsInput ?? 0) > 0) {
      return `Seat is waiting for input (${activity.detail})`;
    }
    if (activity.state === "working") {
      return `Seat is currently working (${activity.detail})`;
    }
    if (paneCheck.state === "attention") {
      return paneCheck.reason === "prompt_draft"
        ? "Composer holds an unsent draft (prompt_draft)"
        : `Pane shows an active interactive prompt (${paneCheck.reason})`;
    }
    if (paneCheck.state === "agent_active") {
      return `Pane shows active work (${paneCheck.reason})`;
    }
    if (paneCheck.state !== "agent_idle") {
      return `The pane could not be read as an empty composer (${paneCheck.reason})`;
    }
    if (sidecar?.tool_confirmation_pending === true) {
      return "Antigravity statusLine reports tool_confirmation_pending=true";
    }
    if (!sidecarCheck.ok || !sidecarCheck.ready) {
      return `Antigravity's own idle report could not be verified for this process and conversation (${sidecarCheck.reason ?? "not ready"})`;
    }
    return null;
  }

  private async readIdleEvidence(input: {
    target: AntigravityRestartTarget;
    pane: string;
    process: { startedAt: string };
    generation: string | null;
    conversationId: string;
  }): Promise<IdleEvidence> {
    const { target, conversationId, generation } = input;
    const paneText = await this.deps.tmux.capturePaneContent(input.pane, 40).catch(() => null);
    const paneCheck = paneText !== null
      ? classifyAntigravityPaneActivity(paneText)
      : { state: "unknown" as const, reason: "capture_unavailable", evidence: null };
    const sidecar = this.deps.antigravity.readSidecar(target.sessionName);
    return {
      activity: describeActivity(this.deps.activity?.getSeatState(target.seat.nodeId) ?? null),
      paneCheck,
      sidecar,
      sidecarCheck: verifyAntigravitySidecarForProcess(sidecar, {
        sessionName: target.sessionName,
        generation,
        processStartedAt: input.process.startedAt,
        expectedConversationId: conversationId,
        idleProof: { nowMs: this.now().getTime(), maxAgeMs: FRESHNESS_THRESHOLD_MS },
      }),
    };
  }

  private resumeTargetProblem(target: AntigravityRestartTarget, conversationId: string): string | null {
    const check = verifyAntigravityResumeTarget({
      conversationId,
      cwd: target.binding.cwd,
      homeDir: this.deps.homeDir ?? this.deps.antigravity.homeDir,
    });
    return check.ok ? null : check.message;
  }

  /**
   * The last look before a signal, after every await that prepared the relaunch: the same foreground process, then still
   * idle with an empty composer, the same stored conversation, and a conversation DB that can still be resumed here.
   * The process proof takes time in which someone can start typing, so the screen and sidecar are read after it, and
   * nothing is awaited once they are.
   */
  private async recheckBeforeStop(
    target: AntigravityRestartTarget,
    observed: ObservedAntigravity,
    generation: string | null,
  ): Promise<string | null> {
    const conversationId = observed.report.conversation.requested;
    const pane = observed.report.pane;
    const proof = await proveAntigravityPaneProcess({
      target: pane, tmux: this.deps.tmux, listProcesses: this.listProcesses, expectedPanePid: observed.panePid,
    });
    if (!proof.ok || !sameAntigravityProcess(proof.process, observed.agyProcess)) {
      return `The pane's agy process is no longer the one planned for (${proof.ok ? "process_changed" : proof.reason})`;
    }
    const idle = this.checkIdleForCutover(await this.readIdleEvidence({
      target, pane, process: observed.agyProcess, generation, conversationId,
    }));
    if (idle) return idle;
    if (this.readStoredConversationId(target.sessionId) !== conversationId) return "The seat's stored conversation changed";
    if ((this.deps.sessionRegistry.currentOccupantTenure(target.seat.nodeId)?.generationUuid ?? null) !== generation) {
      return "The seat's occupant changed";
    }
    return this.resumeTargetProblem(target, conversationId);
  }

  private async restart(
    target: AntigravityRestartTarget,
    observed: ObservedAntigravity,
    progress: RestartProgress,
  ): Promise<AntigravityRestartReport> {
    const { report, panePid, agyProcess } = observed;
    const pane = report.pane;
    const conversationId = report.conversation.requested;

    const generation = this.deps.sessionRegistry.currentOccupantTenure(target.seat.nodeId)?.generationUuid ?? null;
    const binding: NodeBinding = generation
      ? { ...target.binding, launchGeneration: generation }
      : target.binding;

    progress.stage = "prepare";
    const built = await this.deps.antigravity.prepareRestart(binding, { conversationId, preview: false, launchShell: observed.launchShell });
    if (!built.ok) {
      return {
        ...report,
        planOnly: false,
        outcome: "not_started",
        message: `Nothing was stopped: Antigravity restart command could not be prepared (${built.error}).`,
      };
    }
    if (!built.agentName.trim()) {
      return {
        ...report,
        planOnly: false,
        outcome: "not_started",
        message: "Nothing was stopped: Antigravity managed restart requires a per-seat --agent name.",
      };
    }

    const recoveryCommand = built.core;
    const warnings = [...report.warnings, ...built.warnings];
    const baseReport: AntigravityRestartReport = { ...report, planOnly: false, warnings };

    let launched: HarnessLaunchResult;
    let held: AntigravityRestartReport["paneHeld"];
    const notStopped = (why: string, extra: Partial<AntigravityRestartReport> = {}): AntigravityRestartReport => ({
      ...baseReport, ...extra, outcome: "not_started", message: `Nothing was stopped: ${why}.`,
    });
    // The old process is gone and the conversation can no longer be resumed here: relaunching would start another one.
    const notRelaunched = (why: string): AntigravityRestartReport => ({
      ...baseReport,
      outcome: "incomplete",
      recoveryCommand,
      ...(held ? { paneHeld: held } : {}),
      remainingStep: `Repair the conversation's resume target, then resume it in the pane (rig capture ${target.sessionName}).`,
      message: `The original Antigravity exited, but nothing was relaunched: ${why}`,
    });

    if (report.paneShape === "shell_backed") {
      progress.stage = "stop";
      const blocked = await this.recheckBeforeStop(target, observed, generation)
        ?? this.enterFence(target.seat.nodeId, progress, generation);
      if (blocked) return notStopped(blocked);
      const stop = await this.stopUnderShell(pane, panePid, agyProcess);
      if (stop.state !== "stopped") {
        if (stop.state === "running") {
          return {
            ...baseReport,
            outcome: "not_started",
            message: "Antigravity did not exit after SIGTERM and SIGKILL; nothing was restarted and the original process is still running.",
          };
        }
        return {
          ...baseReport,
          outcome: "native_unknown",
          recoveryCommand,
          couldNotSee: [...baseReport.couldNotSee, "whether the original agy process exited and the shell returned to foreground"],
          message: "Signals were sent, but the pane could not be observed afterwards; no relaunch was attempted.",
        };
      }
      baseReport.stop = { path: stop.path, detail: stop.detail };

      progress.stage = "relaunch";
      const unresumable = this.resumeTargetProblem(target, conversationId);
      if (unresumable) return notRelaunched(unresumable);
      launched = await this.deps.antigravity.sendRestartCommand(binding, built.command, {
        conversationId,
        appliedLaunch: built.appliedLaunch,
        warnings: built.warnings,
      });
    } else {
      progress.stage = "pane hold";
      const set = await this.deps.tmux.setRemainOnExit(pane, true);
      const readBack = await this.deps.tmux.getPaneLocalOption(pane, "remain-on-exit");
      const releaseHold = async (why: string) => {
        const undo = readBack !== observed.priorRemainOnExit
          ? await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", observed.priorRemainOnExit)
          : { ok: true as const };
        if (undo.ok) progress.paneHeld = undefined;
        return notStopped(why, undo.ok ? {} : {
          ...(held ? { paneHeld: held } : {}),
          warnings: [...warnings, `remain-on-exit could not be restored: ${undo.message}`],
        });
      };
      if (readBack !== "on") {
        const why = !set.ok ? set.message : readBack === undefined ? "setting could not be read back" : `reads back as ${readBack ?? "unset"}`;
        return releaseHold(`pane could not be held with remain-on-exit (${why})`);
      }
      held = {
        option: "remain-on-exit",
        value: "on",
        previous: observed.priorRemainOnExit,
        detail: "Left on so the pane survives for recovery; restored only after a verified replacement.",
      };
      progress.paneHeld = held;

      progress.stage = "stop";
      const blocked = await this.recheckBeforeStop(target, observed, generation)
        ?? this.enterFence(target.seat.nodeId, progress, generation);
      if (blocked) return releaseHold(blocked);
      const terminated = await terminatePaneInPlace(this.deps.tmux, pane, this.timing, "Antigravity");
      if (!terminated.ok) {
        return this.afterFailedStop(baseReport, observed.chain, held, recoveryCommand, terminated.message);
      }
      baseReport.stop = { path: terminated.path, detail: terminated.detail };

      if (!(await waitPaneDead(this.deps.tmux, pane, this.timing))) {
        return this.afterFailedStop(
          baseReport,
          observed.chain,
          held,
          recoveryCommand,
          "the original agy process exited, but the pane did not read as dead; nothing was respawned",
        );
      }

      progress.stage = "respawn";
      const unresumable = this.resumeTargetProblem(target, conversationId);
      if (unresumable) return notRelaunched(unresumable);
      const respawned = await this.deps.tmux.respawnPane(pane, built.command, {
        cwd: binding.cwd,
        groupSeatOf: target.seat.nodeId,
      });
      if (!respawned.ok) {
        return this.afterFailedStop(baseReport, observed.chain, held, recoveryCommand, `pane could not be respawned: ${respawned.message}`);
      }
      if (respawned.warnings) baseReport.warnings.push(...respawned.warnings);

      progress.stage = "verify";
      launched = await this.deps.antigravity.verifyRestartInPane(binding, {
        conversationId,
        appliedLaunch: built.appliedLaunch,
        warnings: built.warnings,
      });
    }

    if (generation && built.appliedLaunch && (launched.ok || launched.recovery === "attention_required")) {
      new AppliedLaunchObservationStore(this.deps.db).updateCurrentPermissionObservation(
        target.seat.nodeId,
        generation,
        built.appliedLaunch,
      );
    }

    if (!launched.ok) {
      return {
        ...baseReport,
        outcome: "incomplete",
        ...(launched.recovery === "attention_required" ? {} : { recoveryCommand }),
        ...(held ? { paneHeld: held } : {}),
        remainingStep: launched.recovery === "attention_required"
          ? `Resolve what Antigravity shows in the pane (rig capture ${target.sessionName}); OpenRig answered nothing there.`
          : `Check the pane (rig capture ${target.sessionName}) and resume manually if needed.`,
        message: `The original Antigravity exited and relaunch started in the same pane, but readiness was not proven: ${launched.error}`,
      };
    }

    progress.stage = "identity check";
    const verified = await this.verifyReplacement(target, baseReport, agyProcess, generation);
    if (verified.outcome !== "restarted" || !held) {
      return held ? { ...verified, paneHeld: held } : verified;
    }

    progress.stage = "restoring remain-on-exit";
    const restored = await this.deps.tmux.restorePaneOption(pane, "remain-on-exit", observed.priorRemainOnExit);
    progress.paneHeld = restored.ok ? undefined : held;
    return restored.ok
      ? verified
      : {
          ...verified,
          paneHeld: { ...held, detail: `Replacement verified, but remain-on-exit could not be restored: ${restored.message}` },
        };
  }

  private async verifyReplacement(
    target: AntigravityRestartTarget,
    report: AntigravityRestartReport,
    oldProcess: NativeProcessRow,
    generation: string | null,
  ): Promise<AntigravityRestartReport> {
    const proof = await proveAntigravityPaneProcess({ target: report.pane, tmux: this.deps.tmux, listProcesses: this.listProcesses });
    if (!proof.ok) {
      return {
        ...report,
        outcome: "incomplete",
        message: `Antigravity relaunch reported ready, but the bound pane's agy process could not be proven afterwards (${proof.reason}).`,
      };
    }
    const newProc = proof.process;
    if (sameAntigravityProcess(newProc, oldProcess)) {
      return {
        ...report,
        outcome: "incomplete",
        message: "The bound pane still holds the original agy process PID/start time after restart.",
      };
    }

    const sidecar = this.deps.antigravity.readSidecar(target.sessionName);
    const sidecarCheck = verifyAntigravitySidecarForProcess(sidecar, {
      sessionName: target.sessionName,
      generation,
      processStartedAt: newProc.startedAt ?? null,
      expectedConversationId: report.conversation.requested,
    });
    if (!sidecarCheck.ok || !sidecarCheck.ready || sidecarCheck.conversationId !== report.conversation.requested) {
      return {
        ...report,
        outcome: "incomplete",
        newProcess: { pid: newProc.pid, startedAt: newProc.startedAt ?? null },
        message: `Replacement agy process ${newProc.pid} started, but sidecar verification failed: ${sidecarCheck.reason ?? "not ready"}.`,
      };
    }

    let warnings = report.warnings;
    try {
      this.deps.sessionRegistry.recordResumeLaunchProcess(target.sessionId, report.conversation.requested, {
        pid: newProc.pid,
        startedAt: newProc.startedAt,
      });
    } catch (error) {
      warnings = [...warnings, `The replacement process could not be published for the launch fence (${(error as Error).message}). ${FENCE_PENDING_STEP}`];
    }

    return {
      ...report,
      warnings,
      outcome: "restarted",
      conversation: { ...report.conversation, observed: sidecarCheck.conversationId },
      newProcess: { pid: newProc.pid, startedAt: newProc.startedAt ?? null },
      message: `Restarted Antigravity in place (PID ${oldProcess.pid} -> ${newProc.pid}) on conversation ${sidecarCheck.conversationId}.`,
    };
  }

  /**
   * Fence the seat for its next process, or say why it couldn't be: without a recorded pending fence, a delayed hook of
   * the old process could overwrite the conversation this restart resumes, so nothing may be stopped.
   */
  private enterFence(nodeId: string, progress: RestartProgress, generation: string | null): string | null {
    try {
      const before = this.deps.sessionRegistry.enterLaunchFence(nodeId, generation);
      if (!before) return "the seat's launch fence is unavailable in this database";
      progress.fence = before;
      return this.deps.sessionRegistry.launchFence(nodeId)?.state === "pending"
        ? null
        : "the seat's launch fence did not read back as pending";
    } catch (error) {
      return `the seat's launch fence could not be recorded (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  private async stopUnderShell(
    pane: string,
    panePid: number,
    agyProcess: NativeProcessRow,
  ): Promise<
    | { state: "stopped"; path: "graceful" | "forced"; detail: string }
    | { state: "running" | "unknown" }
  > {
    const deadlineAfter = () => this.now().getTime() + this.timing.timeoutMs;
    // `exiting`: the process is gone but its shell isn't back yet. It is never "still running", and never signalled again.
    const isGoneAndShellBack = async (): Promise<"stopped" | "running" | "exiting" | "unknown"> => {
      try {
        const rows = await this.listProcesses();
        if (rows.some((row) => sameAntigravityProcess(row, agyProcess))) return "running";
        const currentPanePid = await this.deps.tmux.getPanePid(pane);
        if (currentPanePid !== panePid) return "unknown";
        const cmd = await this.deps.tmux.getPaneCommand(pane);
        return cmd && isShellForeground(cmd) ? "stopped" : "exiting";
      } catch {
        return "unknown";
      }
    };

    // Graceful SIGTERM first.
    await this.deps.tmux.signalPid(agyProcess.pid, "TERM").catch(() => ({ ok: false as const }));
    let end = deadlineAfter();
    while (this.now().getTime() < end) {
      const check = await isGoneAndShellBack();
      if (check === "stopped") {
        return { state: "stopped", path: "graceful", detail: `agy process ${agyProcess.pid} exited after SIGTERM and shell returned.` };
      }
      if (check === "unknown") return { state: "unknown" };
      await this.timing.sleep(this.timing.pollMs);
    }

    // Fallback SIGKILL after timeout, only while the PID is still this process: one that exited may have been reused.
    const beforeKill = await isGoneAndShellBack();
    if (beforeKill === "stopped") {
      return { state: "stopped", path: "graceful", detail: `agy process ${agyProcess.pid} exited after SIGTERM and shell returned.` };
    }
    if (beforeKill !== "running") return { state: "unknown" };
    await this.deps.tmux.signalPid(agyProcess.pid, "KILL").catch(() => ({ ok: false as const }));
    end = deadlineAfter();
    while (this.now().getTime() < end) {
      const check = await isGoneAndShellBack();
      if (check === "stopped") {
        return { state: "stopped", path: "forced", detail: `agy process ${agyProcess.pid} exited after SIGKILL fallback and shell returned.` };
      }
      if (check === "unknown") return { state: "unknown" };
      await this.timing.sleep(this.timing.pollMs);
    }

    const finalCheck = await isGoneAndShellBack();
    return finalCheck === "stopped"
      ? { state: "stopped", path: "forced", detail: `agy process ${agyProcess.pid} exited after SIGKILL fallback and shell returned.` }
      : { state: finalCheck === "running" ? "running" : "unknown" };
  }

  private async afterFailedStop(
    report: AntigravityRestartReport,
    chain: NativeProcessRow[],
    held: AntigravityRestartReport["paneHeld"],
    recoveryCommand: string,
    detail: string,
  ): Promise<AntigravityRestartReport> {
    const rawObserved = await observeAfterStop(
      this.deps.tmux,
      this.listProcesses,
      report.sessionName,
      report.pane,
      chain,
    );
    const observedAfterStop = {
      pane: rawObserved.pane,
      process: rawObserved.process,
      detail: `pane=${rawObserved.pane}, process=${rawObserved.process}${rawObserved.alive.length ? ` (alive pids: ${rawObserved.alive.join(", ")})` : ""}`,
    };
    return {
      ...report,
      outcome: observedAfterStop.process === "running" ? "not_started" : "incomplete",
      ...(held ? { paneHeld: held } : {}),
      observedAfterStop,
      ...(observedAfterStop.process === "running" ? {} : { recoveryCommand }),
      remainingStep: `Inspect the pane (rig capture ${report.sessionName}); ${detail}.`,
      message: `Antigravity stop/respawn did not complete cleanly: ${detail}.`,
    };
  }

  private async observe(
    target: AntigravityRestartTarget,
    seenStartedSeq: number | null,
  ): Promise<ObservedAntigravity | AntigravityRestartRefusal> {
    const { binding, sessionName, seat } = target;
    const history = restartHistory(this.deps.db, seat.nodeId, seenStartedSeq, this.daemonStartedAt);
    if ("code" in history) return history;

    const pane = binding.tmuxPane;
    let panes: Awaited<ReturnType<InPlaceRestartTmux["listPanes"]>>;
    try {
      panes = await this.deps.tmux.listPanes(sessionName);
    } catch (error) {
      return {
        ok: false,
        code: "tmux_probe_failed",
        message: `tmux pane lookup failed: ${(error as Error).message}; nothing was stopped.`,
      };
    }
    if (!pane || panes.length !== 1 || panes[0]?.id !== pane) {
      return {
        ok: false,
        code: "pane_unverified",
        message: `Session "${sessionName}" must have exactly the seat's bound pane ${pane ?? "(none)"}; observed ${panes.map((p) => p.id).join(", ") || "no panes"}. Nothing was stopped.`,
      };
    }

    const conversationId = this.readStoredConversationId(target.sessionId);
    if (!conversationId || !isValidAntigravityUuid(conversationId)) {
      return {
        ok: false,
        code: "resume_binding_unverified",
        message: "The seat's session has no valid stored Antigravity conversation UUID, so there is nothing to resume in place.",
        guidance: "Record the conversation UUID with: rig seat set-resume-token",
      };
    }

    const precheck = verifyAntigravityResumeTarget({
      conversationId,
      cwd: binding.cwd,
      homeDir: this.deps.homeDir ?? this.deps.antigravity.homeDir,
    });
    if (!precheck.ok) {
      return {
        ok: false,
        code: "resume_target_unverified",
        detail: { code: precheck.code, recovery: precheck.recovery },
        message: `${precheck.message} Nothing was stopped.`,
      };
    }

    const panePid = await this.deps.tmux.getPanePid(pane).catch(() => null);
    if (!panePid) {
      return {
        ok: false,
        code: "pane_unverified",
        message: "The pane's root PID could not be read. Nothing was stopped.",
      };
    }

    let rows: NativeProcessRow[];
    try {
      rows = await this.listProcesses();
    } catch (error) {
      return {
        ok: false,
        code: "tmux_probe_failed",
        message: `Process table lookup failed: ${(error as Error).message}; nothing was stopped.`,
      };
    }

    const selected = selectForegroundAntigravityProcess(rows, panePid);
    if (!selected.ok) {
      return {
        ok: false,
        code: "resume_binding_unverified",
        detail: { process: selected.reason },
        message: `${PROCESS_REJECTIONS[selected.reason]} Nothing was stopped.`,
      };
    }
    const agyProcess = selected.process;

    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const root = byPid.get(panePid);
    const parent = byPid.get(agyProcess.ppid);
    const viaLaunchScript = Boolean(parent && parent.ppid === panePid && isStagedLaunchScript(parent));
    let paneShape: PaneShape;
    if (agyProcess.pid === panePid) {
      paneShape = "direct_native";
    } else if (root && (agyProcess.ppid === panePid || viaLaunchScript) && isShellForeground(executableBase(root))) {
      paneShape = "shell_backed";
    } else {
      return {
        ok: false,
        code: "pane_shape_unknown",
        message: "The pane is neither a shell running agy nor agy itself; nothing was stopped.",
      };
    }

    let priorRemainOnExit: string | null = null;
    if (paneShape === "direct_native") {
      const prior = await this.deps.tmux.getPaneLocalOption(pane, "remain-on-exit");
      if (prior === undefined) {
        return {
          ok: false,
          code: "tmux_probe_failed",
          message: "The pane's remain-on-exit setting could not be read; nothing was stopped.",
        };
      }
      priorRemainOnExit = prior;
    }

    const launchShell = paneShape === "shell_backed" ? executableBase(root!) : ((await this.deps.tmux.getDefaultShell?.()) ?? "/bin/sh");
    const preview = await this.deps.antigravity.prepareRestart(binding, { conversationId, preview: true, launchShell });
    if (!preview.ok) {
      return {
        ok: false,
        code: "relaunch_unavailable",
        message: `Antigravity relaunch command could not be prepared: ${preview.error}. Nothing was stopped.`,
      };
    }

    const generation = this.deps.sessionRegistry.currentOccupantTenure(seat.nodeId)?.generationUuid ?? null;
    const idle = await this.readIdleEvidence({ target, pane, process: agyProcess, generation, conversationId });

    const chain = viaLaunchScript && parent ? [agyProcess, parent] : [agyProcess];
    const childProcesses = descendants(rows, agyProcess.pid, chain).map((row) => ({
      pid: row.pid,
      name: executableBase(row),
    }));

    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          runtime: ANTIGRAVITY_RUNTIME,
          pane,
          paneShape,
          pid: agyProcess.pid,
          startedAt: agyProcess.startedAt ?? null,
          conversationId,
          cwd: binding.cwd,
          agentName: preview.agentName,
          settingsPath: preview.settingsPath,
          model: binding.model ?? null,
          effort: binding.effort ?? null,
          permissionMode: binding.permissionMode ?? null,
          launchPosture: binding.launchPosture ?? null,
        }),
      )
      .digest("hex")
      .slice(0, 24);

    const report: AntigravityRestartReport = {
      ok: true,
      runtime: ANTIGRAVITY_RUNTIME,
      planOnly: true,
      message: "Preview only: nothing was stopped or restarted.",
      fingerprint,
      seat,
      sessionName,
      pane,
      paneShape,
      conversation: {
        requested: conversationId,
        dbPath: precheck.dbPath,
        workspacePaths: precheck.workspacePaths,
      },
      process: { pid: agyProcess.pid, startedAt: agyProcess.startedAt ?? null },
      launch: {
        cwd: binding.cwd,
        agentName: preview.agentName,
        settingsPath: preview.settingsPath,
        model: binding.model ?? null,
        effort: binding.effort ?? null,
        permissionMode: binding.permissionMode ?? null,
        launchPosture: binding.launchPosture ?? null,
        wrapper: binding.launchWrapper ? [...binding.launchWrapper] : null,
      },
      activity: idle.activity,
      paneCheck: idle.paneCheck,
      childProcesses,
      oldProcess: { pid: agyProcess.pid, startedAt: agyProcess.startedAt ?? null },
      ...(history.staleRestart ? { staleRestart: history.staleRestart } : {}),
      ...(history.lastRestart ? { lastRestart: history.lastRestart } : {}),
      recoveryCommand: preview.core || `${shellQuote("agy")} --no-server --agent ${shellQuote(preview.agentName)} --conversation ${shellQuote(conversationId)}`,
      couldNotSee: idle.paneCheck.reason === "capture_unavailable" ? ["pane text could not be captured"] : [],
      notVerified: [...NOT_VERIFIED],
      warnings: [...preview.warnings],
    };

    return {
      report,
      agyProcess,
      chain,
      panePid,
      priorRemainOnExit,
      launchShell,
      idle,
    };
  }

  private readStoredConversationId(sessionId: string): string | null {
    const row = this.deps.db
      .prepare("SELECT resume_type, resume_token FROM sessions WHERE id = ?")
      .get(sessionId) as { resume_type: string | null; resume_token: string | null } | undefined;
    return row?.resume_type === ANTIGRAVITY_RESUME_TYPE ? row.resume_token?.trim() || null : null;
  }

  private persist(event: RigEvent): PersistedEvent | null {
    try {
      return this.deps.eventBus.emit(event);
    } catch {
      return null;
    }
  }
}

function describeActivity(state: ArbitratedSeatState | null): AntigravityRestartReport["activity"] {
  if (!state) {
    return { state: "unknown", needsInput: null, detail: "No arbitrated activity recorded for this seat." };
  }
  if (state.needsInput.count > 0) {
    return {
      state: "needs_input",
      needsInput: state.needsInput.count,
      detail: `Needs input (${state.needsInput.reason ?? "prompt"}).`,
    };
  }
  if (state.activity === "working") {
    return {
      state: "working",
      needsInput: 0,
      detail: `Working (decided by ${state.decidedBy ?? "unknown"}).`,
    };
  }
  if (state.activity === "idle-at-prompt") {
    return {
      state: "idle",
      needsInput: 0,
      detail: `Idle at prompt (decided by ${state.decidedBy ?? "unknown"}).`,
    };
  }
  return { state: "unknown", needsInput: state.needsInput.count, detail: "Activity is unknown." };
}
