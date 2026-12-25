// Built-in Antigravity (agy) runtime adapter: interactive `agy --no-server` TUI in tmux.

import nodePath from "node:path";
import type {
  ForkSource,
  GuidanceChoice,
  HarnessLaunchResult,
  InstalledResource,
  NodeBinding,
  ProjectionResult,
  ReadinessOptions,
  ReadinessResult,
  ResolvedStartupFile,
  RuntimeAdapter,
  StartupDeliveryResult,
} from "../domain/runtime-adapter.js";
import { resolveConcreteHint } from "../domain/runtime-adapter.js";
import type { ProjectionPlan } from "../domain/projection-planner.js";
import { validateResumeToken } from "../domain/resume-token-validation.js";
import { listNativeProcessesOrThrow } from "../domain/native-process-lineage.js";
import {
  compileAntigravitySettingsPermissions,
  mapAntigravityPermissionPolicy,
  readAntigravitySeatPermissions,
  type AntigravitySeatPermissionsRecord,
} from "../domain/antigravity-permissions.js";
import type { TmuxAdapter } from "./tmux.js";
import { paneAtShell } from "./omp-seat-launch.js";
import {
  ANTIGRAVITY_RESUME_TYPE,
  ANTIGRAVITY_RUNTIME,
  findAntigravityProcessInPane,
  verifyAntigravitySidecarForProcess,
  type AntigravityLaunchFsOps,
  type AntigravityLaunchOutcome,
  type AntigravitySeatLauncher,
  type AntigravitySidecar,
} from "./antigravity-launch.js";
import type { AppliedLaunchObservation } from "../domain/permission-drift.js";
import type { InPlaceAntigravityLauncher, PreparedAntigravityRestart } from "./antigravity-restart-in-place.js";
import { verifyAntigravityResumeTarget } from "./antigravity-resume.js";
import {
  listAntigravitySkillDirs,
  materializeAntigravityHooksJson,
  materializeAntigravitySeatAgent,
  mergeAntigravityGuidanceBlock,
  projectAntigravitySeat,
  resolveAntigravitySeatStoragePaths,
  writeSafeAntigravitySeatFile,
  type AntigravitySeatIdentity,
  type AntigravitySeatStoragePaths,
} from "./antigravity-projection.js";

export interface AntigravityAdapterFsOps extends AntigravityLaunchFsOps {
  copyFile?(source: string, destination: string): void;
  listFiles?(dirPath: string): string[];
  removeFile?(path: string): void;
}

export interface AntigravityRuntimeAdapterDeps {
  tmux: TmuxAdapter;
  fsOps: AntigravityAdapterFsOps;
  launcher: AntigravitySeatLauncher;
  openrigHome?: string;
  agentsDir?: string;
  nodeExecutable?: string;
  resolveSeatIdentity?: (nodeId: string) => AntigravitySeatIdentity | null;
  resolveSeatIdentityBySession?: (sessionName: string) => AntigravitySeatIdentity | null;
  boundPaneForSession?: (session: string) => string | null;
  listProcesses?: typeof listNativeProcessesOrThrow;
  /** Override OS homedir in tests so real ~/.gemini is never read or written. */
  homeDir?: string;
}

export class AntigravityRuntimeAdapter implements RuntimeAdapter, InPlaceAntigravityLauncher {
  readonly runtime = ANTIGRAVITY_RUNTIME;
  readonly homeDir?: string;
  private readonly tmux: TmuxAdapter;
  private readonly fs: AntigravityAdapterFsOps;
  private readonly launcher: AntigravitySeatLauncher;
  private readonly openrigHome?: string;
  private readonly agentsDir?: string;
  private readonly nodeExecutable?: string;
  private readonly resolveSeatIdentity?: (nodeId: string) => AntigravitySeatIdentity | null;
  private readonly resolveSeatIdentityBySession?: (sessionName: string) => AntigravitySeatIdentity | null;
  private readonly boundPaneForSession: AntigravityRuntimeAdapterDeps["boundPaneForSession"];
  private readonly listProcesses: typeof listNativeProcessesOrThrow;

  constructor(deps: AntigravityRuntimeAdapterDeps) {
    this.tmux = deps.tmux;
    this.fs = deps.fsOps;
    this.launcher = deps.launcher;
    this.openrigHome = deps.openrigHome;
    this.agentsDir = deps.agentsDir;
    this.nodeExecutable = deps.nodeExecutable;
    this.resolveSeatIdentity = deps.resolveSeatIdentity;
    this.resolveSeatIdentityBySession = deps.resolveSeatIdentityBySession;
    this.boundPaneForSession = deps.boundPaneForSession;
    this.listProcesses = deps.listProcesses ?? listNativeProcessesOrThrow;
    this.homeDir = deps.homeDir;
  }

  private resolveSeatPaths(binding: Pick<NodeBinding, "nodeId" | "tmuxSession" | "canonicalSessionName" | "seatSkillsRoot">): AntigravitySeatStoragePaths {
    const seatIdentity = binding.nodeId ? this.resolveSeatIdentity?.(binding.nodeId) ?? null : null;
    return resolveAntigravitySeatStoragePaths({
      openrigHome: this.openrigHome,
      stateRoot: this.launcher.stateRoot,
      agentsDir: this.agentsDir,
      seatIdentity,
      seatSkillsRoot: binding.seatSkillsRoot,
      sessionName: binding.canonicalSessionName ?? binding.tmuxSession,
    });
  }

  private readStoredPermissions(paths: AntigravitySeatStoragePaths): AntigravitySeatPermissionsRecord | null {
    return readAntigravitySeatPermissions(paths.permissionsPath);
  }

  /** Route per-seat managed guidance exclusively to per-seat `guidance.md` (never repo root). */
  guidanceFileFor(binding: NodeBinding): GuidanceChoice {
    const hasIdentity = Boolean(binding.tmuxSession || binding.seatSkillsRoot || (binding.nodeId && this.resolveSeatIdentity?.(binding.nodeId)));
    if (!hasIdentity) return { file: null };
    return { file: this.resolveSeatPaths(binding).guidancePath };
  }

  skillTargetPath(tmuxSession: string | null, effectiveId: string): string | null {
    if (!tmuxSession) return null;
    const seatIdentity = this.resolveSeatIdentityBySession?.(tmuxSession) ?? null;
    if (seatIdentity && this.openrigHome) {
      const paths = resolveAntigravitySeatStoragePaths({
        openrigHome: this.openrigHome,
        stateRoot: this.launcher.stateRoot,
        agentsDir: this.agentsDir,
        seatIdentity,
        sessionName: tmuxSession,
      });
      return nodePath.join(paths.skillsDir, effectiveId, "SKILL.md");
    }
    return nodePath.join(this.launcher.paths(tmuxSession).skillsDir, effectiveId, "SKILL.md");
  }

  async listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    const hasIdentity = Boolean(binding.tmuxSession || binding.seatSkillsRoot || (binding.nodeId && this.resolveSeatIdentity?.(binding.nodeId)));
    if (!hasIdentity) return [];
    const { skillsDir } = this.resolveSeatPaths(binding);
    const dirs = listAntigravitySkillDirs(skillsDir, this.fs);
    return dirs.map((dir) => ({
      effectiveId: nodePath.basename(dir),
      category: "skill",
      installedPath: dir,
    }));
  }

  async project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    const hasIdentity = Boolean(binding.tmuxSession || binding.seatSkillsRoot || (binding.nodeId && this.resolveSeatIdentity?.(binding.nodeId)));
    if (!hasIdentity) {
      return {
        projected: [],
        skipped: plan.entries.map((entry) => entry.effectiveId),
        failed: [],
      };
    }

    const paths = this.resolveSeatPaths(binding);
    let stored: AntigravitySeatPermissionsRecord | null = null;
    try {
      stored = this.readStoredPermissions(paths);
    } catch (error) {
      return {
        projected: [],
        skipped: [],
        failed: [{ effectiveId: paths.agentName, error: (error as Error).message }],
      };
    }
    const inheritMcp = (binding.antigravityMcp ?? stored?.mcp) !== "none";

    return projectAntigravitySeat({
      plan,
      binding,
      paths,
      inheritMcp,
      nodeExecutable: this.nodeExecutable,
      homeDir: this.homeDir,
      fsOps: this.fs,
    });
  }

  async deliverStartup(
    files: ResolvedStartupFile[],
    binding: NodeBinding,
    sendInteractiveText?: (text: string) => Promise<void>,
  ): Promise<StartupDeliveryResult> {
    const warnings: string[] = [];
    let delivered = 0;
    const failed: Array<{ path: string; error: string }> = [];
    const hasIdentity = Boolean(binding.tmuxSession || binding.seatSkillsRoot || (binding.nodeId && this.resolveSeatIdentity?.(binding.nodeId)));
    const paths = hasIdentity ? this.resolveSeatPaths(binding) : null;
    let agentAssetsChanged = false;

    for (const file of files) {
      let sendingInput = false;
      try {
        const content = this.fs.readFile(file.absolutePath);
        const hint = file.deliveryHint === "auto"
          ? resolveConcreteHint(file.path, content, file.orientation)
          : file.deliveryHint;

        if (hint === "send_text") {
          sendingInput = true;
          if (sendInteractiveText) {
            await sendInteractiveText(content);
          } else {
            if (!binding.tmuxSession) throw new Error("No tmux session bound; no input was sent");
            const textResult = await this.tmux.sendText(binding.tmuxSession, content);
            if (!textResult.ok) throw new Error(textResult.message);
            const submitResult = await this.tmux.sendKeys(binding.tmuxSession, ["Enter"]);
            if (!submitResult.ok) throw new Error(submitResult.message);
          }
        } else if (hint === "skill_install" && paths) {
          const targetDir = nodePath.join(paths.skillsDir, nodePath.basename(nodePath.dirname(file.absolutePath)));
          const targetFile = nodePath.join(targetDir, nodePath.basename(file.path));
          writeSafeAntigravitySeatFile(paths.seatRoot, targetFile, content, this.fs, {
            skillsRoot: paths.skillsDir,
            seatSkillsRefused: binding.seatSkillsRefused,
          });
          agentAssetsChanged = true;
        } else if (hint === "guidance_merge" && paths) {
          // Never write to repo root; always route to per-seat guidance.md with idempotent managed blocks + chunking.
          const merged = mergeAntigravityGuidanceBlock(this.fs, paths.guidancePath, file.path, content, {
            seatRoot: paths.seatRoot,
          });
          warnings.push(...merged.warnings);
          if (merged.ok) agentAssetsChanged = true;
        }
        delivered += 1;
      } catch (err) {
        if (file.required || sendingInput) {
          failed.push({ path: file.path, error: (err as Error).message });
        }
        if (sendingInput) break;
      }
    }

    if (agentAssetsChanged && paths) {
      try {
        const stored = this.readStoredPermissions(paths);
        const inheritMcp = (binding.antigravityMcp ?? stored?.mcp) !== "none";
        materializeAntigravitySeatAgent({
          paths,
          inheritMcp,
          homeDir: this.homeDir,
          fsOps: this.fs,
        });
      } catch (err) {
        warnings.push(`antigravity: could not refresh seat --agent file after startup delivery: ${(err as Error).message}`);
      }
    }

    return { delivered, failed, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  async launchHarness(
    binding: NodeBinding,
    opts: {
      name: string;
      resumeToken?: string;
      forkSource?: ForkSource;
      beforeNativeDispatch?: () => boolean;
    },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot launch the Antigravity harness" };
    }
    if (opts.resumeToken && opts.forkSource) {
      return { ok: false, error: "resumeToken and forkSource are mutually exclusive — pick one" };
    }
    if (opts.forkSource) {
      return {
        ok: false,
        error: "Antigravity native fork is not supported in v1; use fresh or rebuild handover.",
      };
    }

    let conversationId: string | undefined;
    if (opts.resumeToken) {
      const validation = validateResumeToken(this.runtime, opts.resumeToken);
      if (!validation.ok) {
        return { ok: false, error: `antigravity resume: ${validation.error}` };
      }
      const precheck = verifyAntigravityResumeTarget({
        conversationId: validation.token,
        cwd: binding.cwd,
        homeDir: this.homeDir,
      });
      if (!precheck.ok) {
        return {
          ok: false,
          error: precheck.message,
          recovery: precheck.recovery,
          ...(precheck.missingConversation ? { missingConversation: true as const } : {}),
        };
      }
      conversationId = validation.token;
    }

    const paths = this.resolveSeatPaths(binding);
    let stored: AntigravitySeatPermissionsRecord | null = null;
    try {
      stored = this.readStoredPermissions(paths);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }

    const seatRules = binding.antigravityPermissions ?? stored?.rules ?? null;
    const mcp = binding.antigravityMcp ?? stored?.mcp ?? null;
    const inheritMcp = mcp !== "none";

    // Explicit mode in permissions.json or binding.permissionMode governs launch posture/mode.
    let effectivePosture = binding.launchPosture;
    let effectivePermissionMode = binding.permissionMode;
    if (!effectivePermissionMode && stored?.mode) {
      const mapped = mapAntigravityPermissionPolicy({ explicitMode: stored.mode });
      effectivePosture = mapped.launchPosture;
      effectivePermissionMode = mapped.permissionMode;
    }

    let compiledPermissions: ReturnType<typeof compileAntigravitySettingsPermissions>;
    try {
      compiledPermissions = compileAntigravitySettingsPermissions({
        openrigHome: this.openrigHome,
        seatRules,
        homeDir: this.homeDir,
      });
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }

    // Always materialize per-seat hooks.json and --agent before launch so agy allocates
    // conversation_id before Turn 1 and isolates hooks/rules/skills/MCP per seat.
    let agentName: string;
    try {
      if (!this.fs.exists(paths.hooksPath)) {
        materializeAntigravityHooksJson({
          targetHooksPath: paths.hooksPath,
          nodeExecutable: this.nodeExecutable,
          fsOps: this.fs,
        });
      }
      const agent = materializeAntigravitySeatAgent({
        paths,
        inheritMcp,
        homeDir: this.homeDir,
        fsOps: this.fs,
      });
      agentName = binding.antigravityAgentName?.trim() || agent.agentName;
    } catch (error) {
      return {
        ok: false,
        error: `antigravity launch: failed to materialize per-seat --agent definition: ${(error as Error).message}`,
      };
    }

    const outcome = await this.launcher.launch({
      sessionName: binding.tmuxSession,
      canonicalSessionName: binding.canonicalSessionName,
      cwd: binding.cwd,
      seatRoot: paths.seatRoot,
      agentName,
      model: binding.model,
      effort: binding.effort,
      launchPosture: effectivePosture,
      permissionMode: effectivePermissionMode,
      permissions: compiledPermissions,
      launchWrapper: binding.launchWrapper,
      nodeId: binding.nodeId,
      generation: binding.launchGeneration,
      beforeNativeDispatch: opts.beforeNativeDispatch,
      conversationId,
    });

    if (!outcome.ok) {
      if (outcome.reason === "send_failed") {
        return { ok: false, error: outcome.message };
      }
      return {
        ok: false,
        error: `antigravity ${conversationId ? "resume" : "launch"} failed: ${outcome.message}`,
        recovery: "attention_required",
        ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
        ...(outcome.appliedLaunch ? { appliedLaunch: outcome.appliedLaunch } : {}),
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
        ...(outcome.reason === "login_required" || outcome.reason === "trust_gate" ? { gate: outcome.reason } : {}),
      };
    }

    if (conversationId && outcome.conversationId !== conversationId) {
      return {
        ok: false,
        recovery: "attention_required",
        error: "antigravity resume: agy is ready but reported a different conversation UUID",
        appliedLaunch: outcome.appliedLaunch,
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
      };
    }

    const tokenValidation = validateResumeToken(this.runtime, outcome.conversationId);
    if (!tokenValidation.ok) {
      return {
        ok: false,
        error: `antigravity launch: reported malformed conversation UUID (${tokenValidation.error})`,
      };
    }

    return {
      ok: true,
      resumeToken: tokenValidation.token,
      resumeType: ANTIGRAVITY_RESUME_TYPE,
      appliedLaunch: outcome.appliedLaunch,
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    };
  }

  async checkReady(binding: NodeBinding, options?: ReadinessOptions): Promise<ReadinessResult> {
    if (!binding.tmuxSession) return { ready: false, reason: "No tmux session bound" };
    if (!(await this.tmux.hasSession(binding.tmuxSession))) {
      return { ready: false, reason: "tmux session not responsive" };
    }

    const target = binding.tmuxPane ?? this.boundPaneForSession?.(binding.tmuxSession) ?? binding.tmuxSession;
    const panePid = await this.tmux.getPanePid(target).catch(() => null);
    if (!panePid) {
      return { ready: false, code: "awaiting_runtime", reason: "Antigravity pane PID could not be read" };
    }

    let rows;
    try {
      const lister = options?.observationPass
        ? options.observationPass.lister(this.listProcesses, this.listProcesses)
        : this.listProcesses;
      rows = await lister();
    } catch {
      return { ready: false, code: "awaiting_runtime", reason: "Process table could not be read" };
    }

    const agyProc = findAntigravityProcessInPane(rows, panePid);
    if (!agyProc) {
      const cmd = await this.tmux.getPaneCommand(target).catch(() => null);
      if (paneAtShell(cmd)) {
        return { ready: false, code: "runner_exited", reason: "agy is not running: the pane is at a shell" };
      }
      return { ready: false, code: "awaiting_runtime", reason: "No live agy process found in the bound pane" };
    }

    const telemetrySession = binding.canonicalSessionName ?? binding.tmuxSession;
    const sidecar = this.launcher.readSidecar(telemetrySession);
    const verification = verifyAntigravitySidecarForProcess(sidecar, {
      sessionName: telemetrySession,
      generation: binding.launchGeneration ?? null,
      processStartedAt: agyProc.startedAt ?? null,
      expectedConversationId: options?.resumeToken ?? null,
    });

    if (!verification.ready) {
      return {
        ready: false,
        code: verification.code ?? "awaiting_runtime",
        reason: verification.reason ?? "Antigravity has not reported ready yet",
      };
    }

    return { ready: true };
  }

  readSidecar(sessionName: string): AntigravitySidecar | null {
    return this.launcher.readSidecar(sessionName);
  }

  async prepareRestart(
    binding: NodeBinding,
    opts: { conversationId: string; preview?: boolean; launchShell?: string },
  ): Promise<({ ok: true } & PreparedAntigravityRestart) | { ok: false; error: string }> {
    if (!binding.tmuxSession) {
      return { ok: false, error: "No tmux session bound — cannot prepare Antigravity restart" };
    }
    const paths = this.resolveSeatPaths(binding);
    let stored: AntigravitySeatPermissionsRecord | null = null;
    try {
      stored = this.readStoredPermissions(paths);
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }

    const seatRules = binding.antigravityPermissions ?? stored?.rules ?? null;
    const mcp = binding.antigravityMcp ?? stored?.mcp ?? null;
    const inheritMcp = mcp !== "none";

    let effectivePosture = binding.launchPosture;
    let effectivePermissionMode = binding.permissionMode;
    if (!effectivePermissionMode && stored?.mode) {
      const mapped = mapAntigravityPermissionPolicy({ explicitMode: stored.mode });
      effectivePosture = mapped.launchPosture;
      effectivePermissionMode = mapped.permissionMode;
    }

    let compiledPermissions: ReturnType<typeof compileAntigravitySettingsPermissions>;
    try {
      compiledPermissions = compileAntigravitySettingsPermissions({
        openrigHome: this.openrigHome,
        seatRules,
        homeDir: this.homeDir,
      });
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }

    let agentName = binding.antigravityAgentName?.trim() || paths.agentName;
    if (!opts.preview) {
      try {
        if (!this.fs.exists(paths.hooksPath)) {
          materializeAntigravityHooksJson({
            targetHooksPath: paths.hooksPath,
            nodeExecutable: this.nodeExecutable,
            fsOps: this.fs,
          });
        }
        const agent = materializeAntigravitySeatAgent({
          paths,
          inheritMcp,
          homeDir: this.homeDir,
          fsOps: this.fs,
        });
        agentName = binding.antigravityAgentName?.trim() || agent.agentName;
      } catch (error) {
        return {
          ok: false,
          error: `antigravity restart: failed to materialize per-seat --agent definition: ${(error as Error).message}`,
        };
      }
    }

    const prepared = await this.launcher.prepareLaunchCommand({
      sessionName: binding.tmuxSession,
      canonicalSessionName: binding.canonicalSessionName,
      cwd: binding.cwd,
      seatRoot: paths.seatRoot,
      agentName,
      model: binding.model,
      effort: binding.effort,
      launchPosture: effectivePosture,
      permissionMode: effectivePermissionMode,
      permissions: compiledPermissions,
      launchWrapper: binding.launchWrapper,
      nodeId: binding.nodeId,
      generation: binding.launchGeneration,
      conversationId: opts.conversationId,
      preview: opts.preview,
      launchShell: opts.launchShell,
    });
    if (!prepared.ok) return { ok: false, error: prepared.message };

    return {
      ok: true,
      command: prepared.command,
      core: prepared.core,
      agentName,
      settingsPath: prepared.settingsPath,
      appliedLaunch: prepared.appliedLaunch,
      warnings: prepared.warnings,
    };
  }

  async sendRestartCommand(
    binding: NodeBinding,
    command: string,
    opts: { conversationId: string; appliedLaunch: AppliedLaunchObservation; warnings?: string[] },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) return { ok: false, error: "No tmux session bound" };
    const outcome = await this.launcher.sendLaunchCommand(
      {
        sessionName: binding.tmuxSession,
        canonicalSessionName: binding.canonicalSessionName,
        cwd: binding.cwd,
        nodeId: binding.nodeId,
        generation: binding.launchGeneration,
        conversationId: opts.conversationId,
      },
      command,
      opts.appliedLaunch,
      opts.warnings ?? [],
    );
    return this.mapRestartOutcome(outcome, opts.conversationId);
  }

  async verifyRestartInPane(
    binding: NodeBinding,
    opts: { conversationId: string; appliedLaunch: AppliedLaunchObservation; warnings?: string[] },
  ): Promise<HarnessLaunchResult> {
    if (!binding.tmuxSession) return { ok: false, error: "No tmux session bound" };
    const outcome = await this.launcher.verifyRestartReady(
      {
        sessionName: binding.tmuxSession,
        canonicalSessionName: binding.canonicalSessionName,
        cwd: binding.cwd,
        nodeId: binding.nodeId,
        generation: binding.launchGeneration,
        conversationId: opts.conversationId,
      },
      opts.appliedLaunch,
      opts.warnings ?? [],
    );
    return this.mapRestartOutcome(outcome, opts.conversationId);
  }

  private mapRestartOutcome(outcome: AntigravityLaunchOutcome, expectedConversationId: string): HarnessLaunchResult {
    if (!outcome.ok) {
      if (outcome.reason === "send_failed") {
        return { ok: false, error: outcome.message };
      }
      return {
        ok: false,
        error: `antigravity restart failed: ${outcome.message}`,
        recovery: "attention_required",
        ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
        ...(outcome.appliedLaunch ? { appliedLaunch: outcome.appliedLaunch } : {}),
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
        ...(outcome.reason === "login_required" || outcome.reason === "trust_gate" ? { gate: outcome.reason } : {}),
      };
    }
    if (outcome.conversationId !== expectedConversationId) {
      return {
        ok: false,
        recovery: "attention_required",
        error: "antigravity restart: agy is ready but reported a different conversation UUID",
        appliedLaunch: outcome.appliedLaunch,
        ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
      };
    }
    const tokenValidation = validateResumeToken(this.runtime, outcome.conversationId);
    if (!tokenValidation.ok) {
      return {
        ok: false,
        error: `antigravity restart: reported malformed conversation UUID (${tokenValidation.error})`,
      };
    }
    return {
      ok: true,
      resumeToken: tokenValidation.token,
      resumeType: ANTIGRAVITY_RESUME_TYPE,
      appliedLaunch: outcome.appliedLaunch,
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
    };
  }
}
