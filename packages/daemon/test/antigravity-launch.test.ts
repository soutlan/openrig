import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_RESUME_TYPE,
  ANTIGRAVITY_RUNTIME,
  ANTIGRAVITY_STATUSLINE_SOURCE,
  AntigravitySeatLauncher,
  antigravityPostureArgs,
  buildAntigravityArgs,
  buildAntigravityLaunchCommand,
  buildAntigravitySettingsJson,
  normalizeAntigravityModelAndEffort,
  verifyAntigravitySidecarForProcess,
  type AntigravitySidecar,
} from "../src/adapters/antigravity-launch.js";
import { AntigravityRuntimeAdapter } from "../src/adapters/antigravity-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import type { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { createFullTestDb } from "./helpers/test-app.js";

const VALID_UUID = "e4332501-c5d6-44eb-a9f9-a131d0a4ab8a";

function createFsOps() {
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    realpath: (p: string) => fs.realpathSync(p),
  };
}

function createMockTmux(overrides: Partial<TmuxAdapter> = {}): TmuxAdapter {
  return {
    hasSession: vi.fn(async () => true),
    getPanePid: vi.fn(async () => 4000),
    getPaneCommand: vi.fn(async () => "agy"),
    sendShellCommand: vi.fn(async () => ({ ok: true as const })),
    capturePaneContent: vi.fn(async () => "agy tui"),
    sendText: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  } as unknown as TmuxAdapter;
}

describe("Antigravity launch args, settings, and model/effort normalization", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-launch-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("normalizes bare family + effort, strips effort suffix when effort is active, and passes suffixed slug verbatim when effort is unset", () => {
    expect(normalizeAntigravityModelAndEffort("gemini-4-neon", "high")).toEqual({
      model: "gemini-4-neon",
      effort: "high",
      args: ["--model", "gemini-4-neon", "--effort", "high"],
      warnings: [],
    });

    expect(normalizeAntigravityModelAndEffort("gemini-4-neon-high", "xhigh")).toEqual({
      model: "gemini-4-neon",
      effort: "xhigh",
      args: ["--model", "gemini-4-neon", "--effort", "xhigh"],
      warnings: [],
    });

    expect(normalizeAntigravityModelAndEffort("claude-sonnet-5-5-medium", "low")).toEqual({
      model: "claude-sonnet-5-5",
      effort: "low",
      args: ["--model", "claude-sonnet-5-5", "--effort", "low"],
      warnings: [],
    });

    expect(normalizeAntigravityModelAndEffort("gemini-4-neon-high", null)).toEqual({
      model: "gemini-4-neon-high",
      args: ["--model", "gemini-4-neon-high"],
      warnings: [],
    });
  });

  it("omits --effort with a clear warning for effort-free gemini-pro-orchestrator* models", () => {
    for (const model of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"]) {
      const normalized = normalizeAntigravityModelAndEffort(model, "high");
      expect(normalized.model).toBe(model);
      expect(normalized.effort).toBeUndefined();
      expect(normalized.args).toEqual(["--model", model]);
      expect(normalized.warnings).toHaveLength(1);
      expect(normalized.warnings[0]).toContain(model);
      expect(normalized.warnings[0]).toContain("high");
    }
  });

  it("enforces mandatory launch flags (--no-server, posture flags, real HOME, AGY_CLI_DISABLE_AUTO_UPDATE=true)", () => {
    expect(antigravityPostureArgs("auto").args).toEqual(["--mode", "auto", "--sandbox"]);
    expect(antigravityPostureArgs("floor").args).toEqual(["--mode", "accept-edits"]);
    expect(antigravityPostureArgs("full_bypass").args).toEqual(["--dangerously-skip-permissions"]);
    expect(antigravityPostureArgs("floor", "locked").args).toEqual([]);

    const built = buildAntigravityLaunchCommand({
      agyCommand: "/usr/local/bin/agy",
      settingsPath: "/tmp/seat/settings.json",
      agentName: "openrig-rig-lead",
      model: "gemini-4-neon-high",
      effort: "xhigh",
      launchPosture: "auto",
      conversationId: VALID_UUID,
    });

    expect(built.args[0]).toBe("--no-server");
    expect(built.args).toEqual([
      "--no-server",
      "--settings", "/tmp/seat/settings.json",
      "--agent", "openrig-rig-lead",
      "--model", "gemini-4-neon",
      "--effort", "xhigh",
      "--mode", "auto",
      "--sandbox",
      "--conversation", VALID_UUID,
    ]);
    expect(built.command).toContain("AGY_CLI_DISABLE_AUTO_UPDATE=true");
    expect(built.command).toContain("OPENRIG_RUNTIME=antigravity");
    // Must run on real $HOME — never strip environment with env -i or override HOME=.
    expect(built.command).not.toContain("env -i");
    expect(built.command).not.toMatch(/\bHOME=/);
  });

  it("canonicalizes realpath(cwd) in trustedWorkspaces, keeps queuedMessages=queue, and inherits altScreenMode", () => {
    const realWorkspace = path.join(tmpDir, "real-workspace");
    const linkWorkspace = path.join(tmpDir, "link-workspace");
    fs.mkdirSync(realWorkspace, { recursive: true });
    fs.symlinkSync(realWorkspace, linkWorkspace);

    const settings = buildAntigravitySettingsJson({
      cwd: linkWorkspace,
      collectorScriptPath: "/opt/openrig/assets/antigravity-statusline-context.cjs",
      sidecarPath: "/tmp/openrig/state/context-usage/lead@demo.json",
      nodeExecutable: "/usr/bin/node",
    });

    expect(settings.trustedWorkspaces).toEqual([fs.realpathSync(realWorkspace)]);
    expect(settings.queuedMessages).toBe("queue");
    expect("altScreenMode" in settings).toBe(false);
    expect(settings.statusLine).toEqual({
      command: "'/usr/bin/node' '/opt/openrig/assets/antigravity-statusline-context.cjs' '/tmp/openrig/state/context-usage/lead@demo.json'",
      stack_with_default: true,
    });

    const locked = buildAntigravitySettingsJson({
      cwd: realWorkspace,
      collectorScriptPath: "/opt/openrig/assets/antigravity-statusline-context.cjs",
      sidecarPath: "/tmp/openrig/state/context-usage/lead@demo.json",
      permissionMode: "locked",
    });
    expect(locked.agentMode).toBe("");
    expect(locked.toolPermission).toBe("request-review");
  });

  it("proves readiness and pre-Turn-1 UUID identity from live agy lineage + PID/generation-verified statusLine sidecar", async () => {
    const stateRoot = path.join(tmpDir, "state", "antigravity");
    const sidecarDir = path.join(tmpDir, "state", "context-usage");
    fs.mkdirSync(sidecarDir, { recursive: true });
    const sessionName = "lead@demo";
    const sidecarPath = path.join(sidecarDir, "lead@demo.json");

    const processStartedAt = "2026-12-25T10:00:00.000Z";
    const processes: NativeProcessRow[] = [
      { pid: 4000, ppid: 1, pgid: 4000, tpgid: 4010, command: "-zsh", executableName: "zsh", startedAt: "2026-12-25T09:59:00.000Z" },
      { pid: 4010, ppid: 4000, pgid: 4010, tpgid: 4010, command: "agy --no-server", executableName: "agy", startedAt: processStartedAt },
    ];

    const tmux = createMockTmux({
      sendShellCommand: vi.fn(async () => {
        const sample: AntigravitySidecar = {
          source: ANTIGRAVITY_STATUSLINE_SOURCE,
          session_id: VALID_UUID,
          conversation_id: VALID_UUID,
          session_name: sessionName,
          occupant_generation: "gen-1",
          agent_state: "idle",
          model: { id: "gemini-4-neon-high", effort: "high" },
          cli_version: "1.6.4",
          sampled_at: "2026-12-25T10:00:01.000Z",
        };
        fs.writeFileSync(sidecarPath, JSON.stringify(sample), "utf-8");
        return { ok: true as const };
      }),
    });

    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps: createFsOps(),
      stateRoot,
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => sidecarPath,
      listProcesses: async () => processes,
      pollMs: 5,
      maxWaitMs: 500,
    });
    const adapter = new AntigravityRuntimeAdapter({
      tmux,
      fsOps: createFsOps(),
      launcher,
      listProcesses: async () => processes,
      homeDir: tmpDir,
    });

    const binding: NodeBinding = {
      id: "b1",
      nodeId: "n1",
      attachmentType: "tmux",
      tmuxSession: sessionName,
      tmuxWindow: null,
      tmuxPane: "%1",
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: processStartedAt,
      cwd: tmpDir,
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
      launchGeneration: "gen-1",
    };

    const launch = await adapter.launchHarness(binding, { name: sessionName });
    expect(launch.ok).toBe(true);
    if (launch.ok) {
      expect(launch.resumeToken).toBe(VALID_UUID);
      expect(launch.resumeType).toBe(ANTIGRAVITY_RESUME_TYPE);
      expect(launch.warnings?.[0]).toContain("gemini-pro-orchestrator-neon");
    }

    expect(await adapter.checkReady(binding)).toEqual({ ready: true });

    // Never treat authenticating / initializing / stale sidecar as ready.
    const baseSidecar: AntigravitySidecar = {
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      conversation_id: VALID_UUID,
      session_name: sessionName,
      occupant_generation: "gen-1",
      agent_state: "idle",
      sampled_at: "2026-12-25T10:00:01.000Z",
    };
    expect(verifyAntigravitySidecarForProcess({ ...baseSidecar, agent_state: "authenticating" }, {
      sessionName, generation: "gen-1", processStartedAt,
    })).toMatchObject({ ready: false, code: "login_required" });
    expect(verifyAntigravitySidecarForProcess({ ...baseSidecar, agent_state: "initializing" }, {
      sessionName, generation: "gen-1", processStartedAt,
    })).toMatchObject({ ready: false, code: "trust_gate" });
    expect(verifyAntigravitySidecarForProcess({ ...baseSidecar, sampled_at: "2026-12-25T09:59:55.000Z" }, {
      sessionName, generation: "gen-1", processStartedAt,
    })).toMatchObject({ ready: false, code: "awaiting_runtime" });
    expect(verifyAntigravitySidecarForProcess({ ...baseSidecar, occupant_generation: "gen-old" }, {
      sessionName, generation: "gen-1", processStartedAt,
    })).toMatchObject({ ready: false, code: "awaiting_runtime" });

    // Confirm buildAntigravityArgs uses the canonical runtime constant.
    expect(adapter.runtime).toBe(ANTIGRAVITY_RUNTIME);
    expect(buildAntigravityArgs({ agyCommand: "agy", settingsPath: "/tmp/s.json" }).args[0]).toBe("--no-server");
  });

  it("propagates occupant launchGeneration through StartupOrchestrator and ContextMonitor for antigravity seats", async () => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const rig = rigRepo.createRig("demo");
      const node = rigRepo.addNode(rig.id, "core.lead", { runtime: ANTIGRAVITY_RUNTIME, cwd: tmpDir });
      const session = sessionRegistry.registerSession(node.id, "lead@demo");
      const expectedGen = sessionRegistry.currentOccupantTenure(node.id)?.generationUuid;
      expect(expectedGen).toBeTruthy();

      const seenLaunchGenerations: Array<string | undefined> = [];
      const seenReadyGenerations: Array<string | undefined> = [];
      const adapter: RuntimeAdapter = {
        runtime: ANTIGRAVITY_RUNTIME,
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async (b) => {
          seenReadyGenerations.push(b.launchGeneration);
          return { ready: true };
        }),
        launchHarness: vi.fn(async (b) => {
          seenLaunchGenerations.push(b.launchGeneration);
          return { ok: true, resumeToken: VALID_UUID, resumeType: ANTIGRAVITY_RESUME_TYPE };
        }),
      };

      const orchestrator = new StartupOrchestrator({
        db,
        sessionRegistry,
        eventBus,
        tmuxAdapter: createMockTmux(),
        readinessSettings: {
          resolveOne: () => ({ value: 30, source: "default", defaultValue: 30 }),
        } as unknown as Pick<SettingsStore, "resolveOne">,
        sleep: async () => {},
      });

      const binding: NodeBinding = {
        id: "b1",
        nodeId: node.id,
        attachmentType: "tmux",
        tmuxSession: "lead@demo",
        tmuxWindow: null,
        tmuxPane: "%1",
        cmuxWorkspace: null,
        cmuxSurface: null,
        updatedAt: "",
        cwd: tmpDir,
      };

      const result = await orchestrator.startNode({
        rigId: rig.id,
        nodeId: node.id,
        sessionId: session.id,
        sessionName: "lead@demo",
        adapter,
        binding,
        plan: {
          runtime: ANTIGRAVITY_RUNTIME,
          cwd: tmpDir,
          entries: [],
          startup: { files: [], actions: [] },
          conflicts: [],
          noOps: [],
          diagnostics: [],
        },
        resolvedStartupFiles: [],
        startupActions: [],
        isRestore: false,
      });
      expect(result.ok).toBe(true);
      expect(seenLaunchGenerations).toEqual([expectedGen]);

      // ContextMonitor deferred readiness re-check must also supply launchGeneration for antigravity.
      sessionRegistry.updateStatus(session.id, "running");
      sessionRegistry.updateStartupStatus(session.id, "failed");
      sessionRegistry.updateBinding(node.id, { tmuxSession: "lead@demo", tmuxPane: "%1" });
      const monitorReadyGenerations: Array<string | undefined> = [];
      const monitor = new ContextMonitor(
        db,
        new ContextUsageStore(db, { stateDir: tmpDir, codexHomeDir: tmpDir }),
        undefined,
        undefined,
        {
          [ANTIGRAVITY_RUNTIME]: {
            checkReady: async (b) => {
              monitorReadyGenerations.push(b.launchGeneration);
              return { ready: true };
            },
          },
        },
      );
      await monitor.pollOnce();
      expect(monitorReadyGenerations).toEqual([expectedGen]);
    } finally {
      db.close();
    }
  });
});
