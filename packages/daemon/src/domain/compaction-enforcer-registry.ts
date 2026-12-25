import type {
  ClaudeCompactionEnforcer,
  EnforcerInput,
  EnforcerOutcome,
  LiveConversationDelayState,
  ManualCompactionOutcome,
  ManualCompactionStatus,
  ObservedCompaction,
  PreparationState,
  StrandedCompaction,
  UnconfirmedCompaction,
} from "./claude-compaction-enforcer.js";
import type { EarlyNativeCompactionInfo, MissingRecapInfo } from "./compaction-runtime-spec.js";
import type { PickupCompaction } from "./queue-pickup.js";

/**
 * Thin-dispatch multi-runtime compaction enforcer registry.
 *
 * Composes independent runtime-parameterized `ClaudeCompactionEnforcer` instances
 * (e.g. `claude-code`, `codex`, and future `antigravity`) behind one drop-in
 * interface so callers (`ContextMonitor`, `routes/compaction.ts`, `SeatStatusService`,
 * `OccupantInvalidator`, queue/pickup hooks) stay minimal and rebase-friendly.
 */
export class CompactionEnforcerRegistry {
  private readonly byRuntime = new Map<string, ClaudeCompactionEnforcer>();

  constructor(entries: ReadonlyArray<readonly [string, ClaudeCompactionEnforcer]> = []) {
    for (const [runtime, enforcer] of entries) {
      this.byRuntime.set(runtime, enforcer);
    }
  }

  register(runtime: string, enforcer: ClaudeCompactionEnforcer): this {
    this.byRuntime.set(runtime, enforcer);
    return this;
  }

  supportsRuntime(runtime: string | null | undefined): boolean {
    return typeof runtime === "string" && this.byRuntime.has(runtime);
  }

  supportedRuntimes(): string[] {
    return [...this.byRuntime.keys()];
  }

  forRuntime(runtime: string | null | undefined): ClaudeCompactionEnforcer | undefined {
    return typeof runtime === "string" ? this.byRuntime.get(runtime) : undefined;
  }

  private pickForSession(
    sessionName: string,
    runtime?: string | null,
    predicate?: (enforcer: ClaudeCompactionEnforcer) => boolean,
  ): ClaudeCompactionEnforcer | undefined {
    if (runtime) return this.byRuntime.get(runtime);
    if (predicate) {
      for (const enforcer of this.byRuntime.values()) {
        if (predicate(enforcer)) return enforcer;
      }
    }
    for (const enforcer of this.byRuntime.values()) {
      if (
        enforcer.observedCompaction(sessionName) !== null
        || enforcer.hasPendingPostCompactStage(sessionName)
        || enforcer.getPreparationState(sessionName) !== null
        || enforcer.getManualCompactionState(sessionName) !== null
        || enforcer.getUnconfirmedCompaction(sessionName) !== null
        || enforcer.getStrandedCompaction(sessionName) !== null
        || enforcer.getLiveConversationDelay(sessionName) !== null
        || enforcer.getEarlyNativeCompaction(sessionName) !== null
        || enforcer.getMissingRecap(sessionName) !== null
      ) {
        return enforcer;
      }
    }
    return this.byRuntime.values().next().value;
  }

  reconcilePreparations(): void {
    for (const enforcer of this.byRuntime.values()) enforcer.reconcilePreparations();
  }

  recoverSeat(seat: { sessionName: string; cwd?: string | null; runtime: string | null }): void {
    this.forRuntime(seat.runtime)?.recoverSeat(seat);
  }

  async maybeAutoCompact(input: EnforcerInput): Promise<EnforcerOutcome> {
    const enforcer = this.forRuntime(input.runtime);
    if (!enforcer) return { triggered: false, reason: "runtime_filter" };
    return enforcer.maybeAutoCompact(input);
  }

  async drainPendingPreparedCompact(
    input: Parameters<ClaudeCompactionEnforcer["drainPendingPreparedCompact"]>[0],
  ): Promise<EnforcerOutcome> {
    const enforcer = this.forRuntime(input.runtime);
    if (!enforcer) return { triggered: false, reason: "no_pending_stage" };
    return enforcer.drainPendingPreparedCompact(input);
  }

  async drainPendingPostCompactStage(
    input: Parameters<ClaudeCompactionEnforcer["drainPendingPostCompactStage"]>[0],
  ): Promise<EnforcerOutcome> {
    const enforcer = this.forRuntime(input.runtime);
    if (!enforcer) return { triggered: false, reason: "runtime_filter" };
    return enforcer.drainPendingPostCompactStage(input);
  }

  startManualCompact(
    input: EnforcerInput,
    opts: Parameters<ClaudeCompactionEnforcer["startManualCompact"]>[1],
  ): ReturnType<ClaudeCompactionEnforcer["startManualCompact"]> {
    const enforcer = this.forRuntime(input.runtime);
    if (!enforcer) return { triggered: false, stage: "skipped-or-failed", reason: "runtime_filter" };
    return enforcer.startManualCompact(input, opts);
  }

  async triggerManualCompact(
    input: EnforcerInput,
    opts?: Parameters<ClaudeCompactionEnforcer["triggerManualCompact"]>[1],
  ): Promise<ManualCompactionOutcome> {
    const enforcer = this.forRuntime(input.runtime);
    if (!enforcer) return { triggered: false, stage: "skipped-or-failed", reason: "runtime_filter" };
    return enforcer.triggerManualCompact(input, opts);
  }

  observedCompaction(sessionName: string, runtime?: string | null): ObservedCompaction | null {
    if (runtime) return this.forRuntime(runtime)?.observedCompaction(sessionName) ?? null;
    for (const enforcer of this.byRuntime.values()) {
      const observed = enforcer.observedCompaction(sessionName);
      if (observed) return observed;
    }
    return null;
  }

  hasPendingPostCompactStage(sessionName: string, seat?: { cwd?: string | null; runtime: string | null }): boolean {
    if (seat) return this.forRuntime(seat.runtime)?.hasPendingPostCompactStage(sessionName, seat) ?? false;
    for (const enforcer of this.byRuntime.values()) {
      if (enforcer.hasPendingPostCompactStage(sessionName)) return true;
    }
    return false;
  }

  postCompactStageOwedSince(sessionName: string, runtime?: string | null): number | null {
    if (runtime) return this.forRuntime(runtime)?.postCompactStageOwedSince(sessionName) ?? null;
    for (const enforcer of this.byRuntime.values()) {
      const since = enforcer.postCompactStageOwedSince(sessionName);
      if (since !== null) return since;
    }
    return null;
  }

  pickupCompaction(sessionName: string, runtime?: string | null): PickupCompaction | null {
    if (runtime) return this.forRuntime(runtime)?.pickupCompaction(sessionName) ?? null;
    for (const enforcer of this.byRuntime.values()) {
      const pickup = enforcer.pickupCompaction(sessionName);
      if (pickup) return pickup;
    }
    return null;
  }

  getOwedRestore(sessionName: string, runtime?: string | null): ReturnType<ClaudeCompactionEnforcer["getOwedRestore"]> {
    return this.pickForSession(sessionName, runtime, (e) => e.getOwedRestore(sessionName) !== null)?.getOwedRestore(sessionName) ?? null;
  }

  getPreparationState(sessionName: string, runtime?: string | null): PreparationState | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getPreparationState(sessionName) !== null)?.getPreparationState(sessionName) ?? null;
  }

  getManualCompactionState(sessionName: string, runtime?: string | null): ManualCompactionStatus | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getManualCompactionState(sessionName) !== null)?.getManualCompactionState(sessionName) ?? null;
  }

  getStrandedCompaction(sessionName: string, runtime?: string | null): StrandedCompaction | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getStrandedCompaction(sessionName) !== null)?.getStrandedCompaction(sessionName) ?? null;
  }

  getUnconfirmedCompaction(sessionName: string, runtime?: string | null): UnconfirmedCompaction | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getUnconfirmedCompaction(sessionName) !== null)?.getUnconfirmedCompaction(sessionName) ?? null;
  }

  getPreparationNotice(sessionName: string, runtime?: string | null): ReturnType<ClaudeCompactionEnforcer["getPreparationNotice"]> {
    return this.pickForSession(sessionName, runtime, (e) => e.getPreparationNotice(sessionName) !== null)?.getPreparationNotice(sessionName) ?? null;
  }

  getLiveConversationDelay(sessionName: string, runtime?: string | null): LiveConversationDelayState | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getLiveConversationDelay(sessionName) !== null)?.getLiveConversationDelay(sessionName) ?? null;
  }

  getEarlyNativeCompaction(sessionName: string, runtime?: string | null): EarlyNativeCompactionInfo | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getEarlyNativeCompaction(sessionName) !== null)?.getEarlyNativeCompaction(sessionName) ?? null;
  }

  getMissingRecap(sessionName: string, runtime?: string | null): MissingRecapInfo | null {
    return this.pickForSession(sessionName, runtime, (e) => e.getMissingRecap(sessionName) !== null)?.getMissingRecap(sessionName) ?? null;
  }

  getAutomaticThresholdLatch(sessionName: string, runtime?: string | null): boolean {
    if (runtime) return this.forRuntime(runtime)?.getAutomaticThresholdLatch(sessionName) ?? false;
    for (const enforcer of this.byRuntime.values()) {
      if (enforcer.getAutomaticThresholdLatch(sessionName)) return true;
    }
    return false;
  }

  rearmAutomaticThreshold(sessionName: string, runtime?: string | null): boolean {
    const enforcer = this.pickForSession(sessionName, runtime);
    return enforcer ? enforcer.rearmAutomaticThreshold(sessionName) : false;
  }

  cancelPreparation(
    sessionName: string,
    noticeReason?: Parameters<ClaudeCompactionEnforcer["cancelPreparation"]>[1],
    runtime?: string | null,
  ): PreparationState | null {
    if (runtime) return this.forRuntime(runtime)?.cancelPreparation(sessionName, noticeReason) ?? null;
    let last: PreparationState | null = null;
    for (const enforcer of this.byRuntime.values()) {
      const result = enforcer.cancelPreparation(sessionName, noticeReason);
      if (result) last = result;
    }
    return last;
  }

  hasUnsavedRecord(sessionName: string, runtime?: string | null): boolean {
    if (runtime) return this.forRuntime(runtime)?.hasUnsavedRecord(sessionName) ?? false;
    for (const enforcer of this.byRuntime.values()) {
      if (enforcer.hasUnsavedRecord(sessionName)) return true;
    }
    return false;
  }

  recoveryInability(sessionName: string, runtime?: string | null): string | null {
    if (runtime) return this.forRuntime(runtime)?.recoveryInability(sessionName) ?? null;
    for (const enforcer of this.byRuntime.values()) {
      const reason = enforcer.recoveryInability(sessionName);
      if (reason) return reason;
    }
    return null;
  }

  invalidateOccupant(sessionName: string, retiringGeneration?: string): void {
    for (const enforcer of this.byRuntime.values()) {
      enforcer.invalidateOccupant(sessionName, retiringGeneration);
    }
  }
}
