// Antigravity's side of the seat lifecycle: in-place restart, effort reporting, permission changes and readiness
// evidence. `SeatLifecycleService` resolves the seat and applies the refusals every runtime shares, then delegates here.

import type Database from "better-sqlite3";
import type { TmuxAdapter } from "../adapters/tmux.js";
import {
  AntigravityInPlaceRestart,
  type AntigravityRestartDeps,
  type AntigravityRestartRefusal,
  type AntigravityRestartReport,
  type AntigravityRestartTarget,
  type AntigravityRestartVerifyResult,
  type InPlaceAntigravityLauncher,
} from "../adapters/antigravity-restart-in-place.js";
import { ANTIGRAVITY_RUNTIME } from "../adapters/antigravity-launch.js";
import { proveAntigravityPaneProcess } from "../adapters/antigravity-process-proof.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { applyAntigravitySetPermissions, type ApplyAntigravitySetPermissionsSeat } from "./antigravity-permissions.js";
import { observeAntigravityEffortReport } from "./antigravity-telemetry.js";
import type { EventBus } from "./event-bus.js";
import { NativePermissionStore } from "./native-permission-store.js";
import type { NativeProcessLister } from "./native-process-lineage.js";
import type { NodeBinding, RuntimeAdapter } from "./runtime-adapter.js";
import { resolveSeatEffort, type EffortResolution } from "./seat-effort.js";
import type { SeatRefusal } from "./seat-lifecycle-service.js";
import type { SessionRegistry } from "./session-registry.js";

/** The seat an in-place restart is for, once the shared refusals passed. */
export interface AntigravityLifecycleSeat {
  seat: AntigravityRestartTarget["seat"];
  node: { id: string; cwd: string | null; model?: string | null; launchWrapper?: string[] | null } & Parameters<typeof resolveSeatEffort>[0];
  session: { id: string; session_name: string };
  binding: NonNullable<ReturnType<SessionRegistry["getBindingForNode"]>>;
}

export interface AntigravitySeatLifecycleDeps {
  db: Database.Database;
  sessionRegistry: SessionRegistry;
  eventBus: EventBus;
  tmux: TmuxAdapter;
  adapter: RuntimeAdapter | undefined;
  activityOracle?: { getSeatState?(nodeId: string): ArbitratedSeatState | null } | null;
  listProcesses?: NativeProcessLister;
  timing?: AntigravityRestartDeps["timing"];
  daemonStartedAt?: Date;
  /** Resolves the seat again on each call: the lifecycle lease may have been waited for since the last one. */
  resolveSeat: () => Promise<AntigravityLifecycleSeat | SeatRefusal>;
}

export interface AntigravityRestartRequest {
  reason?: string;
  plan?: boolean;
  operator?: string | null;
  fingerprint?: string | null;
}

export class AntigravitySeatLifecycle {
  constructor(private readonly deps: AntigravitySeatLifecycleDeps) {}

  /** The plan is read-only; a restart runs under the seat's lifecycle lease, where the plan is observed again. */
  async restart(nodeId: string, input: AntigravityRestartRequest): Promise<AntigravityRestartReport | AntigravityRestartRefusal | SeatRefusal> {
    const restarter = this.restarter();
    if ("code" in restarter) return restarter;
    if (input.plan) {
      const target = await this.target();
      return "code" in target ? target : restarter.plan(target);
    }
    // Recorded before waiting for the lease: a restart that ran meanwhile refuses this one.
    const seenStartedSeq = restarter.latestStartedSeq(nodeId);
    const run = async () => {
      const target = await this.target();
      if ("code" in target) return target;
      return restarter.execute(target, {
        reason: input.reason ?? "",
        operator: input.operator ?? null,
        seenStartedSeq,
        fingerprint: input.fingerprint ?? null,
      });
    };
    const guard = this.deps.tmux.deliveryGuard;
    return guard && !guard.ownsLifecycle(nodeId) ? guard.lifecycle([nodeId], run) : run();
  }

  async verify(): Promise<AntigravityRestartVerifyResult | SeatRefusal> {
    const restarter = this.restarter();
    if ("code" in restarter) return restarter;
    const target = await this.target();
    return "code" in target ? target : restarter.verify(target);
  }

  private restarter(): AntigravityInPlaceRestart | SeatRefusal {
    const adapter = this.deps.adapter as (RuntimeAdapter & Partial<InPlaceAntigravityLauncher>) | undefined;
    if (!adapter?.prepareRestart || !adapter.sendRestartCommand || !adapter.verifyRestartInPane || !adapter.readSidecar) {
      return { ok: false, code: "runtime_adapter_missing", message: "The Antigravity runtime adapter with in-place restart is unavailable in this daemon." };
    }
    const oracle = this.deps.activityOracle;
    return new AntigravityInPlaceRestart({
      db: this.deps.db,
      sessionRegistry: this.deps.sessionRegistry,
      eventBus: this.deps.eventBus,
      tmux: this.deps.tmux,
      antigravity: adapter as InPlaceAntigravityLauncher,
      activity: oracle?.getSeatState ? { getSeatState: (nodeId) => oracle.getSeatState!(nodeId) } : null,
      listProcesses: this.deps.listProcesses,
      ...(this.deps.timing ? { timing: this.deps.timing } : {}),
      ...(this.deps.daemonStartedAt ? { daemonStartedAt: this.deps.daemonStartedAt } : {}),
    });
  }

  private async target(): Promise<AntigravityRestartTarget | SeatRefusal> {
    const shared = await this.deps.resolveSeat();
    if ("code" in shared) return shared;
    const { seat, node, session, binding } = shared;
    let applied: NodeBinding;
    try {
      applied = new NativePermissionStore(this.deps.db).apply({
        ...binding,
        cwd: node.cwd ?? ".",
        ...(node.model ? { model: node.model } : {}),
        ...(node.launchWrapper?.length ? { launchWrapper: node.launchWrapper } : {}),
      }, ANTIGRAVITY_RUNTIME);
    } catch (error) {
      return { ok: false, code: "permission_selection_refused", message: `Permission selection: ${(error as Error).message}` };
    }
    const savedEffort = resolveSeatEffort(node);
    let launchGeneration: string | undefined;
    try { launchGeneration = this.deps.sessionRegistry.currentOccupantTenure(node.id)?.generationUuid; } catch { /* the restart checks it again */ }
    return {
      seat,
      sessionId: session.id,
      sessionName: session.session_name,
      saved: {
        model: node.model ?? null,
        effort: savedEffort.effective ?? null,
        effortSource: savedEffort.source,
        posture: applied.permissionMode ?? applied.launchPosture ?? null,
      },
      binding: {
        ...applied,
        ...(launchGeneration ? { launchGeneration } : {}),
        ...(savedEffort.effective ? { effort: savedEffort.effective } : {}),
      },
    };
  }
}

/** The effort a running seat was launched with and the one its statusLine reports, tied to one unchanged occupant. */
export function reportAntigravitySeatEffort(input: {
  db: Database.Database;
  sessionRegistry: SessionRegistry;
  nodeId: string;
  session: { id: string; session_name: string };
  target: string;
  saved: EffortResolution;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  transcripts?: Parameters<typeof observeAntigravityEffortReport>[0]["transcripts"];
}): ReturnType<typeof observeAntigravityEffortReport> {
  const { db, sessionRegistry, nodeId, session } = input;
  const latestSession = () => db.prepare(
    "SELECT id, session_name, status, resume_token FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1",
  ).get(nodeId);
  return observeAntigravityEffortReport({
    nodeId,
    sessionName: session.session_name,
    target: input.target,
    saved: input.saved,
    tmux: input.tmux,
    listProcesses: input.listProcesses,
    transcripts: input.transcripts,
    currentGeneration: () => sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid,
    isContinuedByAdoption: (node, generation) => sessionRegistry.isOccupantContinuedByAdoption(node, generation),
    currentResumeToken: () => (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id) as
      { resume_token: string | null } | undefined)?.resume_token?.trim() || null,
    snapshotState: () => JSON.stringify([
      latestSession(),
      sessionRegistry.getBindingForNode(nodeId),
      sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid,
      sessionRegistry.currentOccupantGenerationForSession(session.session_name),
    ]),
  });
}

export interface AntigravityPermissionRequest {
  mode?: string;
  rules?: unknown;
  antigravityPermissions?: unknown;
  antigravityMcp?: string;
  actor: string;
  reason: string;
}

/** Apply a permission request that is Antigravity's to answer; null when another runtime's path should. */
export function setAntigravitySeatPermissions<TSeat extends ApplyAntigravitySetPermissionsSeat>(
  deps: { db: Database.Database; eventBus: EventBus; seat: TSeat; runtime: string },
  request: AntigravityPermissionRequest,
): ReturnType<typeof applyAntigravitySetPermissions<TSeat>> | null {
  const own = request.antigravityPermissions !== undefined || request.antigravityMcp !== undefined;
  if (deps.runtime !== ANTIGRAVITY_RUNTIME) {
    return own
      ? { ok: false, code: "permission_selection_refused", message: "antigravity_permissions and antigravity_mcp are only supported for antigravity seats." }
      : null;
  }
  if (!own && request.rules === undefined && request.mode === undefined) return null;
  return applyAntigravitySetPermissions({
    db: deps.db,
    eventBus: deps.eventBus,
    seat: deps.seat,
    mode: request.mode,
    rules: request.antigravityPermissions !== undefined ? request.antigravityPermissions : request.rules,
    antigravityMcp: request.antigravityMcp,
    actor: request.actor.trim(),
    reason: request.reason.trim(),
  });
}

/** The conversation a readiness check must see, when the seat has one recorded. */
export function antigravityReadinessEvidence(resumeToken: string | null): { resumeToken: string } | undefined {
  return resumeToken ? { resumeToken } : undefined;
}

/**
 * Publish the process an ordinary OpenRig launch started, for a seat an earlier in-place restart left fenced: its own
 * hooks are then admitted and the earlier process's are not. An unfenced seat observes nothing here. Best-effort: an
 * unproven process leaves the fence as it was, which refuses hooks rather than trusting them.
 */
export async function publishAntigravityLaunchProcess(input: {
  sessionRegistry: SessionRegistry;
  nodeId: string;
  sessionId: string;
  target: string | null | undefined;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
}): Promise<void> {
  try {
    if (!input.target || !input.sessionRegistry.launchFence(input.nodeId)) return;
    const proof = await proveAntigravityPaneProcess({ target: input.target, tmux: input.tmux, listProcesses: input.listProcesses });
    if (proof.ok) {
      input.sessionRegistry.recordFreshLaunchProcess(input.sessionId, { pid: proof.process.pid, startedAt: proof.process.startedAt });
    }
  } catch { /* the fence stays as it was */ }
}
