// Antigravity telemetry observation helpers: model, effort, cliVersion, and resume token derivation.
// Kept in a dedicated module so upstream hotspots (current-model-reader, node-inventory,
// seat-effort, resume-token-capture) stay limited to 1-5 line delegation hooks.

import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { lstartToMinTs } from "./codex-thread-id.js";
import { contextSampleOwnership } from "./context-sample-ownership.js";
import { FRESHNESS_THRESHOLD_MS, type ContextUsageStore } from "./context-usage-store.js";
import {
  ANTIGRAVITY_STATUSLINE_SOURCE,
  findAntigravityProcessInPane,
  isEffortFreeAntigravityModel,
  isValidAntigravityUuid,
  parseAntigravitySidecar,
  type AntigravitySidecar,
} from "../adapters/antigravity-launch.js";
import type { NativeProcessLister, NativeProcessRow } from "./native-process-lineage.js";
import { listNativeProcesses, processArgv } from "./native-process-lineage.js";
import { emittedEffortFromArgv, type EffortResolution, type NativeEffortObservation } from "./seat-effort.js";
import type { NodeInventoryEntry } from "./types.js";
import type { ModelObservation } from "./model-divergence/current-model-reader.js";

export const ANTIGRAVITY_CONTEXT_SOURCE = "antigravity_statusline_json" as const;
export const ANTIGRAVITY_MODEL_SOURCE = "antigravity-statusline" as const;

const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+\-]{0,199}$/;
const CLI_VERSION_RE = /^[0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-+][a-zA-Z0-9._-]+)?$/;

export interface AntigravityObservedMetadata {
  conversationId: string | null;
  modelId: string | null;
  effort: string | null;
  cliVersion: string | null;
  agentState: string | null;
  toolConfirmationPending: boolean;
  sampledAt: string | null;
  occupantGeneration: string | null;
  sessionName: string | null;
}

export function extractAntigravityObservedMetadata(raw: unknown): AntigravityObservedMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as AntigravitySidecar;
  if (data.source !== ANTIGRAVITY_STATUSLINE_SOURCE) return null;

  const rawConv = data.conversation_id ?? data.session_id;
  const conversationId = isValidAntigravityUuid(rawConv) ? rawConv.trim() : null;
  const rawModel = typeof data.model?.id === "string" ? data.model.id.trim() : "";
  const modelId = rawModel && MODEL_ID_RE.test(rawModel) ? rawModel : null;
  const rawEffort = typeof data.model?.effort === "string" ? data.model.effort.trim() : "";
  const effort = rawEffort.length > 0 ? rawEffort : null;
  const rawVersion = typeof data.cli_version === "string" ? data.cli_version.trim() : "";
  const cliVersion = rawVersion && CLI_VERSION_RE.test(rawVersion) ? rawVersion : null;
  const agentState = typeof data.agent_state === "string" && data.agent_state.trim() ? data.agent_state.trim() : null;
  const sampledAt = typeof data.sampled_at === "string" && Number.isFinite(Date.parse(data.sampled_at)) ? data.sampled_at : null;
  const occupantGeneration = typeof data.occupant_generation === "string" && data.occupant_generation.trim() ? data.occupant_generation.trim() : null;
  const sessionName = typeof data.session_name === "string" && data.session_name.trim() ? data.session_name.trim() : null;

  return {
    conversationId,
    modelId,
    effort,
    cliVersion,
    agentState,
    toolConfirmationPending: data.tool_confirmation_pending === true,
    sampledAt,
    occupantGeneration,
    sessionName,
  };
}

/**
 * Read observed reasoning effort for an Antigravity seat from its statusLine sidecar file,
 * gated by processStartedAt (ps lstart) so samples from an earlier launch are never reported.
 */
export function readAntigravityNativeEffort(
  sidecarPath: string | null,
  processStartedAt: string | null,
): NativeEffortObservation {
  if (!sidecarPath) {
    return { state: "not_verified", detail: "The Antigravity statusLine sidecar path isn't known to OpenRig." };
  }
  let raw: string;
  try {
    raw = readFileSync(sidecarPath, "utf-8");
  } catch (error) {
    return { state: "not_verified", detail: `The Antigravity statusLine sidecar could not be read: ${(error as Error).message}` };
  }

  return antigravityEffortOfSample(extractAntigravityObservedMetadata(parseAntigravitySidecar(raw)), processStartedAt);
}

/** The effort one statusLine sample reports for the process started at `processStartedAt`. The caller owns the read, so the
 *  sample whose ownership it checked is the sample that answers. */
export function antigravityEffortOfSample(
  meta: AntigravityObservedMetadata | null,
  processStartedAt: string | null,
): NativeEffortObservation {
  const sinceSec = lstartToMinTs(processStartedAt ?? undefined);
  const sinceMs = processStartedAt ? Date.parse(processStartedAt) : NaN;
  if (sinceSec === undefined && !Number.isFinite(sinceMs)) {
    return { state: "not_verified", detail: "The running process's start time could not be read, so a sample can't be tied to this launch." };
  }
  if (!meta) {
    return { state: "not_verified", detail: "The sidecar is not a valid Antigravity statusLine sample." };
  }
  if (!meta.sampledAt) {
    return { state: "not_verified", detail: "The Antigravity statusLine sidecar has no valid sampled_at timestamp." };
  }
  const sampledMs = Date.parse(meta.sampledAt);
  const freshForProcess = sinceSec !== undefined
    ? Math.floor(sampledMs / 1000) >= sinceSec
    : sampledMs >= sinceMs;
  if (!freshForProcess) {
    return { state: "not_verified", detail: "The Antigravity statusLine sidecar predates the running process." };
  }
  if (!meta.effort) {
    return { state: "not_verified", detail: "The Antigravity statusLine sidecar has not reported an effort level yet." };
  }

  return {
    state: "observed",
    value: meta.effort,
    at: meta.sampledAt,
    source: "Antigravity statusLine sidecar",
    outcome: "recorded",
    detail: "Antigravity reported this effort level in its live statusLine telemetry.",
  };
}

/**
 * Observe emitted launch `--effort` and live statusLine sidecar effort for an Antigravity seat,
 * reading the statusLine sidecar (NEVER transcript_path) exactly once, so the verified sample is the one reported,
 * with TOCTOU re-verification of live pane process, binding, token, and occupant generation.
 */
export async function observeAntigravityEffortReport(input: {
  nodeId: string;
  sessionName: string;
  target: string;
  saved: EffortResolution;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  transcripts?: {
    readSidecar(sessionName: string): { ok: true; data: unknown } | { ok: false };
  };
  currentGeneration: () => string | undefined;
  isContinuedByAdoption: (nodeId: string, generation: string) => boolean;
  snapshotState: () => string;
  currentResumeToken: () => string | null;
}): Promise<{
  emitted:
    | { state: "observed"; value: string | null; pid: number; startedAt: string | null; matchesSaved: boolean }
    | { state: "unknown"; detail: string };
  observed: NativeEffortObservation & { matchesEmitted?: boolean };
}> {
  const beforeState = input.snapshotState();
  const originalToken = input.currentResumeToken();
  const originalGeneration = input.currentGeneration();
  const list = input.listProcesses ?? listNativeProcesses;

  const findLiveAgy = async (): Promise<NativeProcessRow | null> => {
    const panePid = await input.tmux.getPanePid(input.target).catch(() => null);
    if (!panePid) return null;
    try {
      const rows = await list();
      return findAntigravityProcessInPane(rows, panePid) ?? null;
    } catch {
      return null;
    }
  };

  const agyProc = await findLiveAgy();
  if (!agyProc) {
    return {
      emitted: { state: "unknown", detail: "No single Antigravity (agy) process could be read in the seat's pane." },
      observed: { state: "not_verified", detail: "The running agy process could not be read, so no statusLine sample can be tied to this launch." },
    };
  }

  const argv = processArgv(agyProc.command);
  const flag = emittedEffortFromArgv("antigravity", argv);
  const emittedValue = flag.flag === "present" ? flag.value : null;
  const emitted = {
    state: "observed" as const,
    value: emittedValue,
    pid: agyProc.pid,
    startedAt: agyProc.startedAt ?? null,
    matchesSaved: emittedValue === input.saved.effective,
  };

  let observed: NativeEffortObservation & { matchesEmitted?: boolean };
  const sidecarRead = input.transcripts?.readSidecar(input.sessionName);
  if (!sidecarRead?.ok) {
    observed = { state: "not_verified", detail: "The Antigravity statusLine sidecar is not available for this seat." };
  } else {
    const meta = extractAntigravityObservedMetadata(sidecarRead.data);
    const generationMatches = !originalGeneration
      || (Boolean(meta?.occupantGeneration)
        && (meta!.occupantGeneration === originalGeneration
          || input.isContinuedByAdoption(input.nodeId, meta!.occupantGeneration!)));
    const sessionMatches = !meta?.sessionName || meta.sessionName === input.sessionName;
    const tokenMatches = !originalToken || !meta?.conversationId || meta.conversationId === originalToken;
    if (!meta || !sessionMatches || !generationMatches || !tokenMatches) {
      observed = { state: "not_verified", detail: "The Antigravity statusLine sidecar does not match the current seat occupant or conversation." };
    } else {
      const native = antigravityEffortOfSample(meta, agyProc.startedAt ?? null);
      observed = native.state === "observed" ? { ...native, matchesEmitted: native.value === emittedValue } : native;
    }
  }

  const afterProc = await findLiveAgy();
  if (
    !afterProc ||
    afterProc.pid !== agyProc.pid ||
    (afterProc.startedAt ?? null) !== (agyProc.startedAt ?? null) ||
    input.snapshotState() !== beforeState
  ) {
    return {
      emitted: { state: "unknown", detail: "The seat or its Antigravity process changed while effort was read." },
      observed: { state: "not_verified", detail: "The launch and statusLine sample could not be tied to the same current occupant." },
    };
  }

  return { emitted, observed };
}

/**
 * Observe an Antigravity seat's current model from its PID/generation-verified statusLine sidecar.
 * Called via a 3-line hook from CurrentModelReader.prepare().
 */
export function prepareAntigravityModelObservation(input: {
  nodeId: string;
  sessionName: string;
  generation: string;
  bootMs: number;
  pane: string;
  panePid: number;
  processes: readonly NativeProcessRow[];
  readSidecar: (sessionName: string) => { ok: true; data: unknown } | { ok: false; reason: string };
  isOccupantContinuedByAdoption: (nodeId: string, generation: string) => boolean;
  occupantUnchanged: (finalPid: number | null) => boolean;
  unknown: (reason: string) => ModelObservation;
  now: () => number;
}): ModelObservation | {
  pane: string;
  recheckOmpWriter?: boolean;
  finish: (finalPid: number | null, unavailableReason?: string, finalProcesses?: readonly NativeProcessRow[] | null) => ModelObservation;
} {
  const writer = findAntigravityProcessInPane(input.processes, input.panePid);
  const startedMs = writer?.startedAt ? Date.parse(writer.startedAt) : NaN;
  const startedSec = lstartToMinTs(writer?.startedAt);
  if (!writer || (!Number.isFinite(startedMs) && startedSec === undefined)) {
    return input.unknown("record-identity-missing-or-ambiguous");
  }

  const readVerified = () => {
    const res = input.readSidecar(input.sessionName);
    if (!res.ok) return null;
    const meta = extractAntigravityObservedMetadata(res.data);
    if (!meta) return null;
    if (meta.sessionName && meta.sessionName !== input.sessionName) return null;
    if (!meta.occupantGeneration) return null;
    if (meta.occupantGeneration !== input.generation && !input.isOccupantContinuedByAdoption(input.nodeId, meta.occupantGeneration)) {
      return null;
    }
    return meta;
  };

  const initial = readVerified();
  if (!initial) return input.unknown("record-identity-missing-or-ambiguous");

  return {
    pane: input.pane,
    recheckOmpWriter: true,
    finish: (finalPid, unavailableReason = "pane-unavailable", finalProcesses) => {
      if (!input.occupantUnchanged(finalPid)) return input.unknown("occupant-changed-during-read");
      if (!finalPid) return input.unknown(unavailableReason);
      if (!finalProcesses) return input.unknown("native-read-unavailable");
      const currentWriter = findAntigravityProcessInPane(finalProcesses, finalPid);
      if (!currentWriter || currentWriter.pid !== writer.pid || currentWriter.startedAt !== writer.startedAt) {
        return input.unknown("occupant-changed-during-read");
      }
      const latest = readVerified();
      if (!latest) return input.unknown("occupant-changed-during-read");
      if (!latest.modelId) return input.unknown("model-identifier-unreadable");
      if (!latest.sampledAt) return input.unknown("record-time-unknown");
      const at = Date.parse(latest.sampledAt);
      const now = input.now();
      const afterStart = startedSec !== undefined
        ? Math.floor(at / 1000) >= startedSec
        : at >= startedMs;
      const afterBoot = at >= input.bootMs;
      if (!Number.isFinite(at) || !afterStart || !afterBoot || at > now || now - at >= FRESHNESS_THRESHOLD_MS) {
        return input.unknown("model-sample-not-current");
      }
      return {
        status: "observed",
        model: latest.modelId,
        source: ANTIGRAVITY_MODEL_SOURCE,
        observedAt: latest.sampledAt,
        generation: input.generation,
        reason: null,
      };
    },
  };
}

/**
 * Attach additive observed `effort` and `cliVersion` fields onto an Antigravity node entry
 * when a current-occupant statusLine sidecar has observed them.
 */
export function attachAntigravityObservedFields<T extends NodeInventoryEntry>(
  db: Database.Database,
  entry: T,
  contextUsageStore: Pick<ContextUsageStore, "readSidecar">,
): T {
  if (entry.runtime !== "antigravity" || entry.sessionStatus !== "running" || !entry.canonicalSessionName) {
    return entry;
  }
  const sidecar = contextUsageStore.readSidecar(entry.canonicalSessionName);
  if (!sidecar.ok) return entry;
  const meta = extractAntigravityObservedMetadata(sidecar.data);
  if (!meta) return entry;

  const owner = contextSampleOwnership(db, entry.nodeId, {
    sessionId: meta.conversationId,
    sessionName: meta.sessionName,
    occupantGeneration: meta.occupantGeneration,
  });
  if (owner !== "current") return entry;

  let nextEffort = entry.effort;
  let nextEffortSource = entry.effortSource;
  if (meta.effort !== null) {
    if (meta.effort !== entry.effort) {
      nextEffort = meta.effort;
      nextEffortSource = "observed";
    }
  } else if (meta.modelId && isEffortFreeAntigravityModel(meta.modelId) && entry.effort !== null) {
    nextEffort = null;
    nextEffortSource = "observed";
  }

  if (nextEffort === entry.effort && nextEffortSource === entry.effortSource && !meta.cliVersion) return entry;

  return {
    ...entry,
    effort: nextEffort,
    effortSource: nextEffortSource,
    ...(meta.cliVersion ? { cliVersion: meta.cliVersion } : {}),
  };
}

/**
 * Derive an Antigravity conversation UUID from the statusLine sidecar, guarding against
 * stale sidecars left over from an earlier process.
 */
export async function deriveAntigravityResumeToken(
  sessionName: string,
  deps: {
    contextUsageStore?: {
      readSidecar(sessionName: string): { ok: true; data: { session_id?: string | null; conversation_id?: string | null; sampled_at?: string | null; source?: string } } | { ok: false; reason: string };
    } | null;
    antigravityProcessStartedAt?: ((sessionName: string) => Promise<string | null>) | null;
  },
): Promise<
  | { outcome: "noop" }
  | { outcome: "token"; token: string }
  | { outcome: "skipped"; reason: "missing_sidecar" | "parse_error" | "stale_sidecar" }
> {
  if (!deps.contextUsageStore) return { outcome: "noop" };
  const sidecar = deps.contextUsageStore.readSidecar(sessionName);
  if (!sidecar.ok) {
    return {
      outcome: "skipped",
      reason: sidecar.reason === "parse_error" ? "parse_error" : "missing_sidecar",
    };
  }
  const rawId = sidecar.data.conversation_id ?? sidecar.data.session_id;
  if (typeof rawId !== "string" || rawId.trim().length === 0) {
    return { outcome: "skipped", reason: "missing_sidecar" };
  }
  if (typeof sidecar.data.sampled_at === "string" && deps.antigravityProcessStartedAt) {
    const sampledMs = Date.parse(sidecar.data.sampled_at);
    if (!Number.isNaN(sampledMs)) {
      let startedAt: string | null = null;
      try {
        startedAt = await deps.antigravityProcessStartedAt(sessionName);
      } catch {
        startedAt = null;
      }
      if (startedAt) {
        const startedSec = lstartToMinTs(startedAt);
        const startedMs = Date.parse(startedAt);
        const stale = startedSec !== undefined
          ? Math.floor(sampledMs / 1000) < startedSec
          : !Number.isNaN(startedMs) && sampledMs < startedMs;
        if (stale) return { outcome: "skipped", reason: "stale_sidecar" };
      }
    }
  }
  return { outcome: "token", token: rawId.trim() };
}
