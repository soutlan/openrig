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
import type { TmuxAdapter } from "./tmux.js";
import { paneAtShell } from "./omp-seat-launch.js";
import {
  ANTIGRAVITY_RESUME_TYPE,
  ANTIGRAVITY_RUNTIME,
  findAntigravityProcessInPane,
  verifyAntigravitySidecarForProcess,
  type AntigravityLaunchFsOps,
  type AntigravitySeatLauncher,
} from "./antigravity-launch.js";
import { verifyAntigravityResumeTarget } from "./antigravity-resume.js";

export interface AntigravityAdapterFsOps extends AntigravityLaunchFsOps {
  copyFile?(source: string, destination: string): void;
  listFiles?(dirPath: string): string[];
}

export interface AntigravityRuntimeAdapterDeps {
  tmux: TmuxAdapter;
  fsOps: AntigravityAdapterFsOps;
  launcher: AntigravitySeatLauncher;
  boundPaneForSession?: (session: string) => string | null;
  listProcesses?: typeof listNativeProcessesOrThrow;
  /** Override OS homedir in tests for fail-closed resume pre-checks. */
  homeDir?: string;
}

export class AntigravityRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = ANTIGRAVITY_RUNTIME;
  private readonly tmux: TmuxAdapter;
  private readonly fs: AntigravityAdapterFsOps;
  private readonly launcher: AntigravitySeatLauncher;
  private readonly boundPaneForSession: AntigravityRuntimeAdapterDeps["boundPaneForSession"];
  private readonly listProcesses: typeof listNativeProcessesOrThrow;
  private readonly homeDir?: string;

  constructor(deps: AntigravityRuntimeAdapterDeps) {
    this.tmux = deps.tmux;
    this.fs = deps.fsOps;
    this.launcher = deps.launcher;
    this.boundPaneForSession = deps.boundPaneForSession;
    this.listProcesses = deps.listProcesses ?? listNativeProcessesOrThrow;
    this.homeDir = deps.homeDir;
  }

  /** Route per-seat managed guidance into seat storage rather than repo root. */
  guidanceFileFor(binding: NodeBinding): GuidanceChoice {
    if (!binding.tmuxSession) return { file: null };
    return { file: this.launcher.paths(binding.tmuxSession).guidancePath };
  }

  skillTargetPath(tmuxSession: string | null, effectiveId: string): string | null {
    if (!tmuxSession) return null;
    return nodePath.join(this.launcher.paths(tmuxSession).skillsDir, effectiveId, "SKILL.md");
  }

  async listInstalled(binding: NodeBinding): Promise<InstalledResource[]> {
    if (!binding.tmuxSession || !this.fs.listFiles) return [];
    const { skillsDir } = this.launcher.paths(binding.tmuxSession);
    if (!this.fs.exists(skillsDir)) return [];
    try {
      const ids = [...new Set(this.fs.listFiles(skillsDir).map((f) => f.split(nodePath.sep)[0]!))].sort();
      return ids.map((id) => ({
        effectiveId: id,
        category: "skill",
        installedPath: nodePath.join(skillsDir, id),
      }));
    } catch {
      return [];
    }
  }

  async project(plan: ProjectionPlan, binding: NodeBinding): Promise<ProjectionResult> {
    // Full per-seat --agent, chunked guidance, hooks.json, and antigravity_permissions
    // projection lands in Ticket 012. Preserve clean per-seat storage without touching repo root.
    const projected: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ effectiveId: string; error: string }> = [];
    if (binding.tmuxSession) {
      this.fs.mkdirp(this.launcher.paths(binding.tmuxSession).seatRoot);
    }
    for (const entry of plan.entries) {
      skipped.push(entry.effectiveId);
    }
    return { projected, skipped, failed };
  }

  async deliverStartup(
    files: ResolvedStartupFile[],
    binding: NodeBinding,
    sendInteractiveText?: (text: string) => Promise<void>,
  ): Promise<StartupDeliveryResult> {
    const warnings: string[] = [];
    let delivered = 0;
    const failed: Array<{ path: string; error: string }> = [];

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
        } else if (hint === "skill_install" && binding.tmuxSession) {
          const { skillsDir } = this.launcher.paths(binding.tmuxSession);
          const targetDir = nodePath.join(skillsDir, nodePath.basename(nodePath.dirname(file.absolutePath)));
          this.fs.mkdirp(targetDir);
          this.fs.writeFile(nodePath.join(targetDir, nodePath.basename(file.path)), content);
        } else if (hint === "guidance_merge" && binding.tmuxSession) {
          const targetPath = binding.guidanceFile ?? this.launcher.paths(binding.tmuxSession).guidancePath;
          this.fs.mkdirp(nodePath.dirname(targetPath));
          const existing = this.fs.exists(targetPath) ? this.fs.readFile(targetPath) : "";
          const next = existing ? `${existing.trimEnd()}\n\n${content}` : content;
          this.fs.writeFile(targetPath, next);
        }
        delivered += 1;
      } catch (err) {
        if (file.required || sendingInput) {
          failed.push({ path: file.path, error: (err as Error).message });
        }
        if (sendingInput) break;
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

    const outcome = await this.launcher.launch({
      sessionName: binding.tmuxSession,
      cwd: binding.cwd,
      model: binding.model,
      effort: binding.effort,
      launchPosture: binding.launchPosture,
      permissionMode: binding.permissionMode,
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

    const sidecar = this.launcher.readSidecar(binding.tmuxSession);
    const verification = verifyAntigravitySidecarForProcess(sidecar, {
      sessionName: binding.tmuxSession,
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
}
