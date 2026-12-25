// Antigravity (agy) launch contract, model/effort normalization, settings builder,
// pane process lineage inspection, and sidecar-backed readiness launcher.

import fs from "node:fs";
import nodePath from "node:path";
import type { TmuxAdapter } from "./tmux.js";
import { shellQuote } from "./shell-quote.js";
import { paneAtShell, paneDescendants, paneShellState } from "./omp-seat-launch.js";
import { lstartToMinTs } from "../domain/codex-thread-id.js";
import {
  listNativeProcesses,
  listNativeProcessesOrThrow,
  type NativeProcessRow,
} from "../domain/native-process-lineage.js";
import type { AppliedLaunchObservation } from "../domain/permission-drift.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import {
  antigravityBaselineAllowRules,
  compileAntigravitySettingsPermissions,
} from "../domain/antigravity-permissions.js";
import { writeSafeAntigravitySeatFile } from "./antigravity-projection.js";
import { selectForegroundAntigravityProcess, type AntigravityProcessRow } from "./antigravity-process-proof.js";

export { isAntigravityProcessRow } from "./antigravity-process-proof.js";

export const ANTIGRAVITY_RUNTIME = "antigravity" as const;
export const ANTIGRAVITY_RESUME_TYPE = "antigravity_id" as const;
export const ANTIGRAVITY_STATUSLINE_SOURCE = "antigravity_statusline" as const;
export const ANTIGRAVITY_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export const ANTIGRAVITY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/i;
const EFFORT_FREE_MODEL_RE = /^gemini-pro-orchestrator(?:[-_].*)?$/i;

export interface AntigravityPermissionsConfig {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface AntigravitySidecar {
  source?: string;
  session_id?: string | null;
  conversation_id?: string | null;
  session_name?: string | null;
  occupant_generation?: string | null;
  transcript_path?: string | null;
  model?: {
    id?: string | null;
    effort?: string | null;
    display_name?: string | null;
  } | null;
  cli_version?: string | null;
  agent_state?: string | null;
  tool_confirmation_pending?: boolean;
  quota?: Record<string, unknown> | null;
  agent?: { name?: string | null } | null;
  cycle_mode?: string | null;
  sandbox?: { enabled?: boolean } | null;
  context_window?: {
    context_window_size?: number | null;
    used_percentage?: number | null;
    remaining_percentage?: number | null;
    total_input_tokens?: number | null;
    total_output_tokens?: number | null;
    current_usage?: unknown;
  } | null;
  sampled_at?: string | null;
}

export interface AntigravitySeatPaths {
  seatRoot: string;
  settingsPath: string;
  guidancePath: string;
  skillsDir: string;
}

export interface AntigravityModelEffortResult {
  model?: string;
  effort?: string;
  args: string[];
  warnings: string[];
}

export interface AntigravitySettingsInput {
  cwd: string;
  collectorScriptPath: string;
  sidecarPath: string;
  nodeExecutable?: string;
  permissionMode?: string;
  permissions?: AntigravityPermissionsConfig;
  openrigHome?: string;
  homeDir?: string;
}

export interface AntigravityLaunchOpts {
  agyCommand: string;
  settingsPath: string;
  agentName?: string;
  model?: string | null;
  effort?: string | null;
  launchPosture?: "floor" | "full_bypass" | "auto";
  permissionMode?: string;
  conversationId?: string;
  nodeExecutable?: string;
  cwd?: string;
}

export interface AntigravityLaunchFsOps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  realpath?(path: string): string;
}

export interface AntigravitySeatLauncherDeps {
  tmux: TmuxAdapter;
  fsOps: AntigravityLaunchFsOps;
  stateRoot: string;
  collectorScriptPath: string;
  contextSidecarPath: (sessionName: string) => string;
  openrigHome?: string;
  homeDir?: string;
  seatLaunchEnvironment?: SeatLaunchEnvironment;
  resolveAgyExecutable?: () => string | undefined;
  nodeExecutable?: string;
  listProcesses?: typeof listNativeProcesses;
  sleep?: (ms: number) => Promise<void>;
  monotonicMs?: () => number;
  pollMs?: number;
  maxWaitMs?: number;
}

export interface AntigravityLaunchRequest {
  /** The physical tmux session the launch is typed into (a staging session during a runtime switch). */
  sessionName: string;
  /** The seat's canonical session, which `OPENRIG_SESSION_NAME` and the statusLine sidecar carry. Defaults to `sessionName`. */
  canonicalSessionName?: string;
  cwd: string;
  seatRoot?: string;
  model?: string | null;
  effort?: string | null;
  launchPosture?: "floor" | "full_bypass" | "auto";
  permissionMode?: string;
  permissions?: AntigravityPermissionsConfig;
  agentName?: string;
  launchWrapper?: readonly string[];
  beforeNativeDispatch?: () => boolean;
  nodeId?: string;
  generation?: string;
  conversationId?: string;
  /** In-place restart only: the shell that will run this command, since the pane's foreground is still the old `agy`. */
  launchShell?: string;
}

/** The identity an `agy` launch reports telemetry under, wherever its pane physically is. */
export function antigravityTelemetrySession(request: Pick<AntigravityLaunchRequest, "sessionName" | "canonicalSessionName">): string {
  return request.canonicalSessionName ?? request.sessionName;
}

export type AntigravityLaunchOutcome =
  | {
      ok: true;
      conversationId: string;
      sidecar: AntigravitySidecar;
      appliedLaunch: AppliedLaunchObservation;
      warnings?: string[];
    }
  | {
      ok: false;
      reason: "send_failed" | "exited" | "timeout" | "login_required" | "trust_gate" | "conversation_mismatch";
      message: string;
      evidence?: string;
      appliedLaunch?: AppliedLaunchObservation;
      warnings?: string[];
    };

export interface AntigravitySidecarVerification {
  ok: boolean;
  ready: boolean;
  conversationId: string | null;
  agentState: string | null;
  reason?: string;
  code?: string;
}

export function isValidAntigravityUuid(value: unknown): value is string {
  return typeof value === "string" && ANTIGRAVITY_UUID_RE.test(value.trim());
}

export function isEffortFreeAntigravityModel(model: string | null | undefined): boolean {
  return typeof model === "string" && EFFORT_FREE_MODEL_RE.test(model.trim());
}

/**
 * Normalize model and effort into agy CLI flags.
 * - Effort-free models (gemini-pro-orchestrator*) omit --effort with a warning.
 * - When an effective effort is active, any trailing -(none|low|medium|high|xhigh|max)
 *   suffix is stripped from model so agy does not exit 1 on a model/effort conflict.
 * - When effort is unset, model is passed verbatim (bare family or catalog slug).
 */
export function normalizeAntigravityModelAndEffort(
  rawModel?: string | null,
  rawEffort?: string | null,
): AntigravityModelEffortResult {
  const model = rawModel?.trim() || undefined;
  const effort = rawEffort?.trim() || undefined;
  const warnings: string[] = [];
  const args: string[] = [];

  if (model && isEffortFreeAntigravityModel(model)) {
    args.push("--model", model);
    if (effort) {
      warnings.push(
        `antigravity: model "${model}" does not support reasoning effort; omitting --effort "${effort}".`,
      );
    }
    return { model, args, warnings };
  }

  if (effort) {
    const normalizedModel = model ? model.replace(EFFORT_SUFFIX_RE, "") : undefined;
    if (normalizedModel) args.push("--model", normalizedModel);
    args.push("--effort", effort);
    return {
      ...(normalizedModel ? { model: normalizedModel } : {}),
      effort,
      args,
      warnings,
    };
  }

  if (model) {
    args.push("--model", model);
    return { model, args, warnings };
  }

  return { args, warnings };
}

/**
 * Map OpenRig launch posture / permission mode onto agy CLI flags.
 * Auto mode requires BOTH --mode auto and --sandbox on the CLI.
 */
export function antigravityPostureArgs(
  launchPosture?: "floor" | "full_bypass" | "auto",
  permissionMode?: string,
): { args: string[]; appliedLaunch: AppliedLaunchObservation } {
  if (permissionMode === "locked") {
    return {
      args: [],
      appliedLaunch: {
        runtime: ANTIGRAVITY_RUNTIME,
        axis: "permission",
        state: "observed",
        value: "request-review",
        reason: "emitted_launch_arguments",
      },
    };
  }
  if (launchPosture === "full_bypass" || permissionMode === "bypass" || permissionMode === "yolo") {
    return {
      args: ["--dangerously-skip-permissions"],
      appliedLaunch: {
        runtime: ANTIGRAVITY_RUNTIME,
        axis: "permission",
        state: "observed",
        value: "bypass",
        reason: "emitted_launch_arguments",
      },
    };
  }
  if (launchPosture === "auto" || permissionMode === "auto") {
    return {
      args: ["--mode", "auto", "--sandbox"],
      appliedLaunch: {
        runtime: ANTIGRAVITY_RUNTIME,
        axis: "permission",
        state: "observed",
        value: "auto",
        reason: "emitted_launch_arguments",
      },
    };
  }
  return {
    args: ["--mode", "accept-edits"],
    appliedLaunch: {
      runtime: ANTIGRAVITY_RUNTIME,
      axis: "permission",
      state: "observed",
      value: "accept-edits",
      reason: "emitted_launch_arguments",
    },
  };
}

export function canonicalizeAntigravityCwd(
  cwd: string,
  realpathFn: (target: string) => string = (target) => fs.realpathSync(target),
): string {
  const resolved = nodePath.resolve(cwd);
  try {
    return realpathFn(resolved);
  } catch {
    return resolved;
  }
}

export function safeAntigravitySessionDirName(sessionName: string): string {
  return sessionName.replace(/[^a-zA-Z0-9@._-]/g, "_");
}

export function antigravitySeatPaths(stateRoot: string, sessionName: string): AntigravitySeatPaths {
  const seatRoot = nodePath.join(stateRoot, safeAntigravitySessionDirName(sessionName));
  return {
    seatRoot,
    settingsPath: nodePath.join(seatRoot, "settings.json"),
    guidancePath: nodePath.join(seatRoot, "guidance.md"),
    skillsDir: nodePath.join(seatRoot, "skills"),
  };
}

/**
 * Build per-seat --settings JSON for agy.
 * - Pre-seeds realpath(cwd) in trustedWorkspaces.
 * - Keeps queuedMessages: "queue".
 * - Deliberately omits altScreenMode so the operator's global preference is inherited.
 * - Wires statusLine collector with stack_with_default: true.
 */
export function buildAntigravitySettingsJson(
  input: AntigravitySettingsInput,
  realpathFn?: (target: string) => string,
): Record<string, unknown> {
  const canonicalCwd = canonicalizeAntigravityCwd(input.cwd, realpathFn);
  const nodeBin = input.nodeExecutable?.trim() || "node";
  const statusLineCommand = [
    shellQuote(nodeBin),
    shellQuote(input.collectorScriptPath),
    shellQuote(input.sidecarPath),
  ].join(" ");

  const settings: Record<string, unknown> = {
    trustedWorkspaces: [canonicalCwd],
    queuedMessages: "queue",
    statusLine: {
      command: statusLineCommand,
      stack_with_default: true,
    },
  };

  if (input.permissionMode === "locked") {
    // agy 1.6.4 schema rejects "default"; "" selects default review mode.
    settings.agentMode = "";
    settings.toolPermission = "request-review";
  }

  // Always emit all 3 permissions arrays so omitted keys never inherit global permissions.allow.
  const resolvedPermissions = input.permissions
    ? {
        allow: [...input.permissions.allow],
        ask: [...input.permissions.ask],
        deny: [...input.permissions.deny],
      }
    : input.homeDir !== undefined
      ? compileAntigravitySettingsPermissions({
          openrigHome: input.openrigHome,
          homeDir: input.homeDir,
        })
      : {
          allow: antigravityBaselineAllowRules(input.openrigHome),
          ask: [],
          deny: [],
        };
  settings.permissions = resolvedPermissions;

  return settings;
}

export function buildAntigravityArgs(opts: AntigravityLaunchOpts): {
  args: string[];
  appliedLaunch: AppliedLaunchObservation;
  warnings: string[];
} {
  const args: string[] = ["--no-server", "--settings", opts.settingsPath];

  if (opts.agentName?.trim()) {
    args.push("--agent", opts.agentName.trim());
  }

  const normalized = normalizeAntigravityModelAndEffort(opts.model, opts.effort);
  args.push(...normalized.args);

  const posture = antigravityPostureArgs(opts.launchPosture, opts.permissionMode);
  args.push(...posture.args);

  if (opts.conversationId?.trim()) {
    args.push("--conversation", opts.conversationId.trim());
  }

  return {
    args,
    appliedLaunch: posture.appliedLaunch,
    warnings: normalized.warnings,
  };
}

/**
 * Build POSIX launch command for agy.
 * Runs on the operator's real $HOME (never strips or overrides HOME), disables
 * auto-update with AGY_CLI_DISABLE_AUTO_UPDATE=true, and stamps OPENRIG_RUNTIME=antigravity.
 */
export function buildAntigravityLaunchCommand(opts: AntigravityLaunchOpts): {
  command: string;
  args: string[];
  appliedLaunch: AppliedLaunchObservation;
  warnings: string[];
} {
  const built = buildAntigravityArgs(opts);
  const envAssignments = [
    "AGY_CLI_DISABLE_AUTO_UPDATE=true",
    `OPENRIG_RUNTIME=${ANTIGRAVITY_RUNTIME}`,
    ...(opts.nodeExecutable?.trim() ? [`OPENRIG_NODE=${opts.nodeExecutable.trim()}`] : []),
    ...(opts.cwd?.trim() ? [`OPENRIG_SEAT_PROJECT_DIR=${opts.cwd.trim()}`] : []),
  ];
  const command = [
    "/usr/bin/env",
    ...envAssignments.map(shellQuote),
    shellQuote(opts.agyCommand),
    ...built.args.map(shellQuote),
  ].join(" ");
  return {
    command,
    args: built.args,
    appliedLaunch: built.appliedLaunch,
    warnings: built.warnings,
  };
}

/** The pane's one live foreground `agy` (see `antigravity-process-proof.ts`), or undefined when it isn't proven. */
export function findAntigravityProcessInPane<T extends AntigravityProcessRow>(rows: readonly T[], panePid: number): T | undefined {
  const selected = selectForegroundAntigravityProcess(rows, panePid);
  return selected.ok ? selected.process : undefined;
}

export async function observeAntigravityPaneStartedAt(input: {
  target: string;
  tmux: Pick<TmuxAdapter, "getPanePid">;
  listProcesses?: () => Promise<NativeProcessRow[]> | NativeProcessRow[];
}): Promise<string | null> {
  const panePid = await input.tmux.getPanePid(input.target);
  if (!panePid) return null;
  const list = input.listProcesses ?? listNativeProcesses;
  const rows = await list();
  const proc = findAntigravityProcessInPane(rows, panePid);
  return proc?.startedAt ?? null;
}

export function parseAntigravitySidecar(raw: string): AntigravitySidecar | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as AntigravitySidecar;
  } catch {
    return null;
  }
}

function sidecarSampledAtOrAfterProcessStart(sampledAt: string, processStartedAt: string): boolean {
  const sampledMs = Date.parse(sampledAt);
  if (!Number.isFinite(sampledMs)) return false;
  const startedSec = lstartToMinTs(processStartedAt);
  if (startedSec !== undefined) {
    return Math.floor(sampledMs / 1000) >= startedSec;
  }
  const startedMs = Date.parse(processStartedAt);
  if (!Number.isFinite(startedMs)) return false;
  return sampledMs >= startedMs;
}

/**
 * Verify a statusLine sidecar belongs to the live `agy` process and proves readiness:
 * - source === "antigravity_statusline"
 * - session_name and occupant_generation match (when expected)
 * - sampled_at >= process.startedAt
 * - valid UUID conversation_id (and matches expectedConversationId when resuming)
 * - agent_state === "idle" (authenticating/initializing/error never read as idle)
 */
export function verifyAntigravitySidecarForProcess(
  sidecar: AntigravitySidecar | null,
  opts: {
    sessionName: string;
    generation?: string | null;
    processStartedAt?: string | null;
    expectedConversationId?: string | null;
    /** The sample must stand on its own as proof of idleness now: it names this session and a known occupant, and is recent. */
    idleProof?: { nowMs: number; maxAgeMs: number };
  },
): AntigravitySidecarVerification {
  if (!sidecar) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity statusLine sidecar has not been written yet" };
  }
  if (sidecar.source !== ANTIGRAVITY_STATUSLINE_SOURCE) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Sidecar was not produced by Antigravity statusLine collector" };
  }
  if (sidecar.session_name && sidecar.session_name !== opts.sessionName) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity sidecar belongs to a different session" };
  }
  if (opts.idleProof && (!sidecar.session_name || !opts.generation)) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity sidecar's session or occupant could not be verified" };
  }
  if (opts.generation && sidecar.occupant_generation !== opts.generation) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity sidecar generation does not match current occupant" };
  }
  if (!sidecar.sampled_at || !Number.isFinite(Date.parse(sidecar.sampled_at))) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity sidecar has no valid sampled_at timestamp" };
  }
  if (opts.idleProof && !(Math.abs(opts.idleProof.nowMs - Date.parse(sidecar.sampled_at)) <= opts.idleProof.maxAgeMs)) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity sidecar sample is not recent" };
  }
  if (!opts.processStartedAt) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity process start time could not be verified" };
  }
  if (!sidecarSampledAtOrAfterProcessStart(sidecar.sampled_at, opts.processStartedAt)) {
    return { ok: false, ready: false, conversationId: null, agentState: null, code: "awaiting_runtime", reason: "Antigravity sidecar predates the running agy process" };
  }

  const agentState = typeof sidecar.agent_state === "string" ? sidecar.agent_state.trim() : null;
  const rawConversationId = sidecar.conversation_id ?? sidecar.session_id ?? null;
  const conversationId = isValidAntigravityUuid(rawConversationId) ? rawConversationId.trim() : null;

  if (agentState === "authenticating") {
    return { ok: false, ready: false, conversationId, agentState, code: "login_required", reason: "Antigravity is waiting for authentication (run 'agy login')" };
  }
  if (agentState === "initializing") {
    return { ok: false, ready: false, conversationId, agentState, code: "trust_gate", reason: "Antigravity is still initializing (check workspace trust or onboarding screen)" };
  }
  if (agentState === "error") {
    return { ok: false, ready: false, conversationId, agentState, code: "runtime_error", reason: "Antigravity statusLine reported agent_state=error" };
  }
  if (!conversationId) {
    return { ok: false, ready: false, conversationId: null, agentState, code: "awaiting_runtime", reason: "Antigravity has not reported a valid conversation UUID yet" };
  }
  if (opts.expectedConversationId && conversationId !== opts.expectedConversationId) {
    return { ok: false, ready: false, conversationId, agentState, code: "conversation_mismatch", reason: "Antigravity reported a different conversation UUID than requested" };
  }
  if (agentState !== "idle") {
    return { ok: false, ready: false, conversationId, agentState, code: "awaiting_runtime", reason: `Antigravity agent_state is "${agentState ?? "unknown"}", waiting for "idle"` };
  }

  return { ok: true, ready: true, conversationId, agentState };
}

async function withinMs<T>(read: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), Math.max(ms, 1)); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class AntigravitySeatLauncher {
  readonly stateRoot: string;
  private readonly tmux: TmuxAdapter;
  private readonly fs: AntigravityLaunchFsOps;
  private readonly deps: AntigravitySeatLauncherDeps;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: AntigravitySeatLauncherDeps) {
    this.deps = deps;
    this.tmux = deps.tmux;
    this.fs = deps.fsOps;
    this.stateRoot = deps.stateRoot;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private processLister(): typeof listNativeProcesses {
    return this.deps.listProcesses ?? listNativeProcessesOrThrow;
  }

  paths(sessionName: string): AntigravitySeatPaths {
    return antigravitySeatPaths(this.stateRoot, sessionName);
  }

  sidecarPath(sessionName: string): string {
    return this.deps.contextSidecarPath(sessionName);
  }

  readSidecar(sessionName: string): AntigravitySidecar | null {
    const filePath = this.sidecarPath(sessionName);
    if (!this.fs.exists(filePath)) return null;
    try {
      return parseAntigravitySidecar(this.fs.readFile(filePath));
    } catch {
      return null;
    }
  }

  async prepareLaunchCommand(
    request: AntigravityLaunchRequest & { preview?: boolean },
  ): Promise<
    | {
        ok: true;
        command: string;
        core: string;
        settingsPath: string;
        appliedLaunch: AppliedLaunchObservation;
        warnings: string[];
      }
    | { ok: false; message: string }
  > {
    const { sessionName } = request;
    if (request.launchWrapper?.length && !this.deps.seatLaunchEnvironment) {
      return { ok: false, message: "launch_wrapper support unavailable; no agent started." };
    }
    const agentName = request.agentName?.trim();
    if (!agentName) {
      return {
        ok: false,
        message: "Antigravity managed launch requires a per-seat --agent name.",
      };
    }

    const telemetrySession = antigravityTelemetrySession(request);
    const fallbackPaths = this.paths(telemetrySession);
    const seatRoot = request.seatRoot ?? fallbackPaths.seatRoot;
    const settingsPath = nodePath.join(seatRoot, "settings.json");
    const sidecarPath = this.sidecarPath(telemetrySession);
    if (!request.preview) {
      try {
        const settings = buildAntigravitySettingsJson(
          {
            cwd: request.cwd,
            collectorScriptPath: this.deps.collectorScriptPath,
            sidecarPath,
            nodeExecutable: this.deps.nodeExecutable,
            permissionMode: request.permissionMode,
            permissions: request.permissions,
            openrigHome: this.deps.openrigHome,
            homeDir: this.deps.homeDir,
          },
          this.fs.realpath,
        );
        writeSafeAntigravitySeatFile(seatRoot, settingsPath, `${JSON.stringify(settings, null, 2)}\n`, this.fs);
      } catch (error) {
        return {
          ok: false,
          message: `Antigravity launch refused: could not safely write per-seat settings.json (${(error as Error).message}).`,
        };
      }
    }

    let agyCommand = "agy";
    try {
      agyCommand = this.deps.resolveAgyExecutable?.() ?? "agy";
    } catch {
      // Fall back to pane PATH lookup if agy isn't on the daemon PATH.
    }

    const canonicalCwd = canonicalizeAntigravityCwd(request.cwd, this.fs.realpath);
    const built = buildAntigravityLaunchCommand({
      agyCommand,
      settingsPath,
      agentName,
      model: request.model,
      effort: request.effort,
      launchPosture: request.launchPosture,
      permissionMode: request.permissionMode,
      conversationId: request.conversationId,
      nodeExecutable: this.deps.nodeExecutable,
      cwd: canonicalCwd,
    });

    let command = built.command;
    if (!request.preview && this.deps.seatLaunchEnvironment) {
      try {
        command = await this.deps.seatLaunchEnvironment.command(sessionName, built.command, {
          cwd: request.cwd,
          nodeId: request.nodeId,
          generation: request.generation,
          runtime: ANTIGRAVITY_RUNTIME,
          launchWrapper: request.launchWrapper,
          ...(request.launchShell !== undefined ? { launchShell: request.launchShell } : {}),
        });
      } catch {
        return {
          ok: false,
          message: "Antigravity launch environment unavailable; no agent started.",
        };
      }
    }

    return {
      ok: true,
      command,
      core: built.command,
      settingsPath,
      appliedLaunch: built.appliedLaunch,
      warnings: built.warnings,
    };
  }

  async sendLaunchCommand(
    request: AntigravityLaunchRequest,
    command: string,
    appliedLaunch: AppliedLaunchObservation,
    warnings: string[] = [],
  ): Promise<AntigravityLaunchOutcome> {
    const idle = await paneDescendants(this.tmux, request.sessionName, this.processLister());
    const beforeInput = request.beforeNativeDispatch;
    if (beforeInput && !beforeInput()) {
      return { ok: false, reason: "send_failed", message: "Antigravity launch selection changed before dispatch." };
    }

    const sent = await this.tmux.sendShellCommand(
      request.sessionName,
      command,
      beforeInput ? () => { if (!beforeInput()) throw new Error("Antigravity launch selection changed before input"); } : undefined,
      { execInScript: true },
    );
    if (!sent.ok) {
      return { ok: false, reason: "send_failed", message: `Failed to send Antigravity launch command: ${sent.message}` };
    }

    return this.waitForReady(request, appliedLaunch, warnings, idle);
  }

  async verifyRestartReady(
    request: AntigravityLaunchRequest,
    appliedLaunch: AppliedLaunchObservation,
    warnings: string[] = [],
  ): Promise<AntigravityLaunchOutcome> {
    return this.waitForReady(request, appliedLaunch, warnings, null);
  }

  async launch(request: AntigravityLaunchRequest): Promise<AntigravityLaunchOutcome> {
    const prepared = await this.prepareLaunchCommand(request);
    if (!prepared.ok) {
      return { ok: false, reason: "send_failed", message: prepared.message };
    }
    return this.sendLaunchCommand(request, prepared.command, prepared.appliedLaunch, prepared.warnings);
  }

  private async waitForReady(
    request: AntigravityLaunchRequest,
    appliedLaunch: AppliedLaunchObservation,
    warnings: string[],
    idle: ReadonlySet<number> | null,
  ): Promise<AntigravityLaunchOutcome> {
    const pollMs = Math.max(this.deps.pollMs ?? 250, 1);
    const maxWaitMs = this.deps.maxWaitMs ?? 20_000;
    const clock = this.deps.monotonicMs ?? (() => performance.now());
    const startedAt = clock();
    const shellGraceMs = 3_000;
    const shellReadEveryMs = 4 * pollMs;
    let lastShellRead: number | null = null;
    let shellSeen = 0;
    let lastVerification: AntigravitySidecarVerification | null = null;

    for (;;) {
      const panePid = await this.tmux.getPanePid(request.sessionName).catch(() => null);
      if (panePid) {
        let rows: NativeProcessRow[] | null = null;
        try {
          rows = await this.processLister()();
        } catch {
          rows = null;
        }
        const agyProc = rows ? findAntigravityProcessInPane(rows, panePid) : undefined;
        if (agyProc) {
          shellSeen = 0;
          const telemetrySession = antigravityTelemetrySession(request);
          const sidecar = this.readSidecar(telemetrySession);
          const verification = verifyAntigravitySidecarForProcess(sidecar, {
            sessionName: telemetrySession,
            generation: request.generation,
            processStartedAt: agyProc.startedAt ?? null,
            expectedConversationId: request.conversationId ?? null,
          });
          lastVerification = verification;
          if (verification.ok && verification.ready && verification.conversationId && sidecar) {
            return {
              ok: true,
              conversationId: verification.conversationId,
              sidecar,
              appliedLaunch,
              ...(warnings.length > 0 ? { warnings } : {}),
            };
          }
          if (verification.code === "conversation_mismatch") {
            return {
              ok: false,
              reason: "conversation_mismatch",
              message: verification.reason ?? "Antigravity reported a different conversation UUID than requested",
              evidence: await this.paneTail(request.sessionName),
              appliedLaunch,
              ...(warnings.length > 0 ? { warnings } : {}),
            };
          }
        }
      }

      const elapsed = clock() - startedAt;
      if (elapsed >= maxWaitMs) {
        const evidence = await this.paneTail(request.sessionName);
        if (lastVerification?.code === "login_required") {
          return {
            ok: false,
            reason: "login_required",
            message: lastVerification.reason ?? "Antigravity is waiting for authentication",
            evidence,
            appliedLaunch,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        if (lastVerification?.code === "trust_gate") {
          return {
            ok: false,
            reason: "trust_gate",
            message: lastVerification.reason ?? "Antigravity stalled during initialization",
            evidence,
            appliedLaunch,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
        return {
          ok: false,
          reason: "timeout",
          message: lastVerification?.reason
            ? `timed out waiting for Antigravity to become ready (${lastVerification.reason})`
            : "timed out waiting for Antigravity to report ready",
          evidence,
          appliedLaunch,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }

      if (elapsed >= shellGraceMs && (lastShellRead === null || elapsed - lastShellRead >= shellReadEveryMs)) {
        lastShellRead = elapsed;
        const observed = await withinMs(
          paneShellState(this.tmux, request.sessionName, this.processLister(), idle),
          maxWaitMs - elapsed,
          "unknown",
        );
        const atShell = observed === "returned" || (idle === null && paneAtShell(await this.tmux.getPaneCommand(request.sessionName)));
        shellSeen = atShell ? shellSeen + 1 : 0;
        if (shellSeen >= 2) {
          return {
            ok: false,
            reason: "exited",
            message: "Antigravity exited during startup before reporting ready",
            evidence: await this.paneTail(request.sessionName),
            appliedLaunch,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }
      }

      const left = maxWaitMs - (clock() - startedAt);
      if (left > 0) await this.sleep(Math.min(pollMs, left));
    }
  }

  private async paneTail(sessionName: string): Promise<string> {
    const pane = (await this.tmux.capturePaneContent(sessionName, 40).catch(() => null)) ?? "";
    return pane.split("\n").filter((line) => line.trim()).slice(-12).join("\n");
  }
}
