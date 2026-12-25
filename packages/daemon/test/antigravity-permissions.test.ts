import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  antigravityBaselineAllowRules,
  antigravityPermissionsFilePath,
  applyAntigravitySetPermissions,
  compileAntigravitySettingsPermissions,
  mapAntigravityPermissionPolicy,
  persistAntigravitySpecPermissions,
  readAntigravitySeatPermissions,
  readGlobalAntigravityDenyFloor,
  validateAntigravityMcp,
  validateAntigravityPermissionRules,
} from "../src/domain/antigravity-permissions.js";
import {
  antigravityPostureArgs,
  AntigravitySeatLauncher,
  buildAntigravitySettingsJson,
} from "../src/adapters/antigravity-launch.js";
import { AntigravityRuntimeAdapter } from "../src/adapters/antigravity-runtime-adapter.js";
import { defaultAntigravityProjectionFsOps } from "../src/adapters/antigravity-projection.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { createFullTestDb } from "./helpers/test-app.js";

describe("Antigravity native permissions, policy mapping, MCP opt-out, and --settings compiler", () => {
  let tmpDir: string;
  let homeDir: string;
  let openrigHome: string;
  let prevOpenrigHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-perms-test-"));
    homeDir = path.join(tmpDir, "home");
    openrigHome = path.join(tmpDir, "openrig-home");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(openrigHome, { recursive: true });
    prevOpenrigHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = openrigHome;
  });

  afterEach(() => {
    if (prevOpenrigHome === undefined) delete process.env.OPENRIG_HOME;
    else process.env.OPENRIG_HOME = prevOpenrigHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("maps permission_policy natively (locked, standard/open/floor, auto, yolo) and reports builtin:auto cleanly in NativePermissionStore", () => {
    // Pure policy mapping checks.
    expect(mapAntigravityPermissionPolicy({ policyRef: "builtin:locked", posture: "floor" })).toEqual({
      effectiveMode: "locked",
      launchPosture: "floor",
      permissionMode: "locked",
    });
    expect(mapAntigravityPermissionPolicy({ policyRef: "builtin:standard", posture: "floor" })).toEqual({
      effectiveMode: "accept-edits",
      launchPosture: "floor",
    });
    expect(mapAntigravityPermissionPolicy({ policyRef: "builtin:open", posture: "floor" })).toEqual({
      effectiveMode: "accept-edits",
      launchPosture: "floor",
    });
    expect(mapAntigravityPermissionPolicy({ policyRef: "builtin:auto", posture: "auto" })).toEqual({
      effectiveMode: "auto",
      launchPosture: "auto",
      permissionMode: "auto",
    });
    expect(mapAntigravityPermissionPolicy({ policyRef: "builtin:yolo", posture: "full_bypass" })).toEqual({
      effectiveMode: "full_bypass",
      launchPosture: "full_bypass",
    });

    // Flag & settings verification for builtin:locked (never falls back to --mode accept-edits).
    expect(antigravityPostureArgs("floor", "locked").args).toEqual([]);
    const lockedSettings = buildAntigravitySettingsJson({
      cwd: tmpDir,
      collectorScriptPath: "/opt/collector.cjs",
      sidecarPath: "/tmp/sidecar.json",
      permissionMode: "locked",
    });
    expect(lockedSettings.agentMode).toBe("");
    expect(lockedSettings.toolPermission).toBe("request-review");
    expect(antigravityPostureArgs("auto", "auto").args).toEqual(["--mode", "auto", "--sandbox"]);
    expect(antigravityPostureArgs("floor").args).toEqual(["--mode", "accept-edits"]);
    expect(antigravityPostureArgs("full_bypass").args).toEqual(["--dangerously-skip-permissions"]);

    // NativePermissionStore (both member-level and rig-level) must report builtin:auto as auto
    // (never misreporting as launching at floor) and wire permissionMode:"locked" for builtin:locked.
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const store = new NativePermissionStore(db);

      const rigAuto = rigRepo.createRig("rig-auto");
      db.prepare("UPDATE rigs SET permission_policy = ?, rig_policy_launch_posture = ? WHERE id = ?")
        .run("builtin:auto", "auto", rigAuto.id);
      const rigLevelAutoNode = rigRepo.addNode(rigAuto.id, "core.lead", { runtime: "antigravity", cwd: tmpDir });
      const memberLockedNode = rigRepo.addNode(rigAuto.id, "core.locked", {
        runtime: "antigravity",
        cwd: tmpDir,
        permissionPolicy: "builtin:locked",
      });
      const memberAutoNode = rigRepo.addNode(rigAuto.id, "core.member-auto", {
        runtime: "antigravity",
        cwd: tmpDir,
        permissionPolicy: "builtin:auto",
      });
      const memberYoloNode = rigRepo.addNode(rigAuto.id, "core.yolo", {
        runtime: "antigravity",
        cwd: tmpDir,
        permissionPolicy: "builtin:yolo",
      });
      const codexAutoNode = rigRepo.addNode(rigAuto.id, "core.codex", {
        runtime: "codex",
        cwd: tmpDir,
        permissionPolicy: "builtin:auto",
      });

      // Rig-level builtin:auto on antigravity -> auto, NO fallbackReason.
      const resolvedRigAuto = store.resolve(rigLevelAutoNode.id, "antigravity");
      expect(resolvedRigAuto).toEqual({
        effectiveMode: "auto",
        source: "rig_spec",
        launchPosture: "auto",
        permissionMode: "auto",
      });

      // Member-level builtin:auto on antigravity -> auto, NO fallbackReason.
      const resolvedMemberAuto = store.resolve(memberAutoNode.id, "antigravity");
      expect(resolvedMemberAuto).toEqual({
        effectiveMode: "auto",
        source: "member_spec",
        launchPosture: "auto",
        permissionMode: "auto",
      });

      // Member-level builtin:locked on antigravity -> permissionMode: "locked" (PR #1 P2-4).
      const resolvedLocked = store.resolve(memberLockedNode.id, "antigravity");
      expect(resolvedLocked).toEqual({
        effectiveMode: "locked",
        source: "member_spec",
        launchPosture: "floor",
        permissionMode: "locked",
      });
      const overrideLocked = store.launchOverride(memberLockedNode.id, "antigravity");
      expect(overrideLocked.launchPosture).toBe("floor");
      expect(overrideLocked.permissionMode).toBe("locked");

      // Member-level builtin:yolo -> full_bypass.
      expect(store.resolve(memberYoloNode.id, "antigravity")).toMatchObject({
        effectiveMode: "full_bypass",
        launchPosture: "full_bypass",
      });

      // Codex still reports no-auto-mode fallback as before.
      const resolvedCodex = store.resolve(codexAutoNode.id, "codex");
      expect(resolvedCodex.launchPosture).toBe("floor");
      expect(resolvedCodex.fallbackReason).toContain("Codex has no auto mode");
    } finally {
      db.close();
    }
  });

  it("validates antigravity_permissions and antigravity_mcp in RigSpecSchema and round-trips via RigSpecCodec", () => {
    const validRules = validateAntigravityPermissionRules({
      allow: ["command(npm test)", "command(regex:git (status|diff))", "read_file(/workspace)", "read_url(docs.example.com)"],
      ask: ["write_file(/workspace/config)", "execute_url(localhost:3000)"],
      deny: ["mcp(broker/*)", "mcp(broker/place_order)", "mcp(*)", "download_url(untrusted.example)"],
    });
    expect(validRules.allow).toHaveLength(4);
    expect(validRules.ask).toHaveLength(2);
    expect(validRules.deny).toHaveLength(4);
    expect(validateAntigravityMcp("none")).toBe("none");

    // Reject invalid rule syntax (Claude syntax, empty targets, bare mcp server, unknown keys).
    expect(() => validateAntigravityPermissionRules({ allow: ["Bash(git *)"] })).toThrow(/invalid Antigravity permission rule|unsupported Antigravity permission action/);
    expect(() => validateAntigravityPermissionRules({ deny: ["mcp__broker__place_order"] })).toThrow();
    expect(() => validateAntigravityPermissionRules({ deny: ["mcp(broker)"] })).toThrow(/<server>\/<tool>/);
    expect(() => validateAntigravityPermissionRules({ allow: ["command()"] })).toThrow();
    expect(() => validateAntigravityPermissionRules({ allow: ["command(regex:)"] })).toThrow();
    expect(() => validateAntigravityPermissionRules({ extra: [] })).toThrow(/unsupported key/);
    expect(() => validateAntigravityMcp("all")).toThrow(/must be "none"/);

    // RigSpecSchema + RigSpecCodec round-trip.
    const rawSpec = {
      version: "0.2",
      name: "agy-team",
      pods: [
        {
          id: "core",
          label: "Core",
          members: [
            {
              id: "lead",
              agent_ref: "local:agents/lead",
              profile: "default",
              runtime: "antigravity",
              cwd: ".",
              permission_policy: "builtin:auto",
              antigravity_permissions: {
                allow: ["command(npm test)"],
                deny: ["mcp(broker/*)"],
              },
              antigravity_mcp: "none",
            },
          ],
          edges: [],
        },
      ],
      edges: [],
    };
    const validation = RigSpecSchema.validate(rawSpec);
    expect(validation.valid).toBe(true);
    const normalized = RigSpecSchema.normalize(rawSpec);
    expect(normalized.pods[0]?.members[0]?.antigravityPermissions).toEqual({
      allow: ["command(npm test)"],
      ask: [],
      deny: ["mcp(broker/*)"],
    });
    expect(normalized.pods[0]?.members[0]?.antigravityMcp).toBe("none");

    const roundTripped = RigSpecCodec.parse(RigSpecCodec.serialize(normalized));
    expect(RigSpecSchema.validate(roundTripped).valid).toBe(true);

    // Reject antigravity_permissions / antigravity_mcp on non-antigravity runtimes.
    const wrongRuntime = {
      ...rawSpec,
      pods: [
        {
          ...rawSpec.pods[0],
          members: [{ ...rawSpec.pods[0]!.members[0], runtime: "claude-code" }],
        },
      ],
    };
    const wrongRes = RigSpecSchema.validate(wrongRuntime);
    expect(wrongRes.valid).toBe(false);
    expect(wrongRes.errors.some((e) => e.includes("antigravity_permissions: only valid when runtime is \"antigravity\""))).toBe(true);
    expect(wrongRes.errors.some((e) => e.includes("antigravity_mcp: only valid when runtime is \"antigravity\""))).toBe(true);
  });

  it("persists antigravity_permissions, mode, and antigravity_mcp strictly in per-seat permissions.json with zero SQLite node_permission_selections rows", async () => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const rig = rigRepo.createRig("demo");
      const node = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: tmpDir });
      sessionRegistry.registerSession(node.id, "lead@demo");

      const service = new SeatLifecycleService({
        db,
        rigRepo,
        sessionRegistry,
        eventBus,
        tmuxAdapter: {} as TmuxAdapter,
      });

      // Set native agy rules via setPermissions.
      const rulesRes = await service.setPermissions({
        seatRef: "lead@demo",
        antigravityPermissions: { allow: ["command(npm test)"], ask: ["write_file(/etc)"], deny: ["mcp(broker/*)"] },
        actor: "operator@host",
        reason: "scope seat tools",
      });
      expect(rulesRes.ok).toBe(true);

      // Set explicit locked mode via setPermissions.
      const modeRes = await service.setPermissions({
        seatRef: "lead@demo",
        mode: "locked",
        actor: "operator@host",
        reason: "require review",
      });
      expect(modeRes.ok).toBe(true);

      // Set antigravity_mcp: "none" via setPermissions.
      const mcpRes = await service.setPermissions({
        seatRef: "lead@demo",
        antigravityMcp: "none",
        actor: "operator@host",
        reason: "disable mcp",
      });
      expect(mcpRes.ok).toBe(true);

      // Verify persisted JSON file and ZERO rows in SQLite node_permission_selections.
      const permsPath = antigravityPermissionsFilePath({ rigId: rig.id, logicalId: "core.lead" }, openrigHome);
      expect(fs.existsSync(permsPath)).toBe(true);
      const stored = readAntigravitySeatPermissions(permsPath);
      expect(stored?.mode).toBe("locked");
      expect(stored?.rules).toEqual({
        allow: ["command(npm test)"],
        ask: ["write_file(/etc)"],
        deny: ["mcp(broker/*)"],
      });
      expect(stored?.mcp).toBe("none");

      const sqliteCount = (db.prepare("SELECT COUNT(*) AS c FROM node_permission_selections").get() as { c: number }).c;
      expect(sqliteCount).toBe(0);

      // NativePermissionStore reads the persisted JSON mode + rules + mcp.
      const store = new NativePermissionStore(db);
      expect(store.resolve(node.id, "antigravity")).toEqual({
        source: "explicit",
        effectiveMode: "locked",
        launchPosture: "floor",
        permissionMode: "locked",
      });
      expect(store.launchOverride(node.id, "antigravity")).toMatchObject({
        launchPosture: "floor",
        permissionMode: "locked",
        antigravityMcp: "none",
        antigravityPermissions: {
          allow: ["command(npm test)"],
          ask: ["write_file(/etc)"],
          deny: ["mcp(broker/*)"],
        },
      });

      // Clearing mode back to inherit removes mode while preserving rules and mcp.
      const clearMode = await service.setPermissions({
        seatRef: "lead@demo",
        mode: "inherit",
        actor: "operator@host",
        reason: "inherit policy",
      });
      expect(clearMode.ok).toBe(true);
      const afterClear = readAntigravitySeatPermissions(permsPath);
      expect(afterClear?.mode).toBeUndefined();
      expect(afterClear?.mcp).toBe("none");

      // Corrupt permissions.json fails closed on read, partial set-permissions, and spec persistence
      // so unrelated deny rules or MCP opt-out are never silently discarded.
      fs.writeFileSync(permsPath, "{ corrupt", "utf-8");
      expect(() => readAntigravitySeatPermissions(permsPath)).toThrow(/Invalid Antigravity permissions/);
      const partialOnCorrupt = await service.setPermissions({
        seatRef: "lead@demo",
        mode: "locked",
        actor: "operator@host",
        reason: "should fail closed on corrupt record",
      });
      expect(partialOnCorrupt).toMatchObject({ ok: false, code: "permission_selection_refused" });
      expect(() =>
        persistAntigravitySpecPermissions(
          { rigId: rig.id, logicalId: "core.lead" },
          { rules: { allow: [], ask: [], deny: ["mcp(*)"] } },
          openrigHome,
        ),
      ).toThrow(/Invalid Antigravity permissions/);

      // After explicit removal of corrupt file, spec persistence succeeds cleanly.
      fs.unlinkSync(permsPath);
      persistAntigravitySpecPermissions({ rigId: rig.id, logicalId: "core.lead" }, { rules: { allow: [], ask: [], deny: ["mcp(*)"] } }, openrigHome);
      expect(readAntigravitySeatPermissions(permsPath)?.rules?.deny).toEqual(["mcp(*)"]);
    } finally {
      db.close();
    }
  });

  it("always emits all 3 permissions arrays in per-seat --settings, blocks global allow inheritance, and unions host global deny floor", () => {
    const globalSettingsDir = path.join(homeDir, ".gemini", "antigravity-cli");
    fs.mkdirSync(globalSettingsDir, { recursive: true });
    fs.writeFileSync(
      path.join(globalSettingsDir, "settings.json"),
      JSON.stringify({
        permissions: {
          allow: ["command(personal-unrestricted-tool)", "write_file(*)"],
          ask: ["command(personal-ask-only)"],
          deny: ["command(rm -rf /)", "read_file(**/.env)"],
        },
      }),
      "utf-8",
    );

    const compiled = compileAntigravitySettingsPermissions({
      openrigHome,
      homeDir,
      seatRules: {
        allow: ["command(npm test)"],
        ask: ["command(git push)"],
        deny: ["mcp(broker/*)"],
      },
    });

    // Baseline includes command(rig) + compaction-restore reads under openrigHome.
    const baseline = antigravityBaselineAllowRules(openrigHome);
    expect(baseline).toContain("command(rig)");
    expect(baseline.some((r) => r.startsWith("read_file(") && r.includes("/compaction"))).toBe(true);
    expect(baseline.some((r) => r.startsWith("read_file(") && r.includes("/run/compaction-restore"))).toBe(true);

    // Seat allow = baseline + seat allow; NEVER inherits personal global allow.
    for (const rule of baseline) expect(compiled.allow).toContain(rule);
    expect(compiled.allow).toContain("command(npm test)");
    expect(compiled.allow).not.toContain("command(personal-unrestricted-tool)");
    expect(compiled.allow).not.toContain("write_file(*)");

    // Seat ask = seat ask only; NEVER inherits personal global ask.
    expect(compiled.ask).toEqual(["command(git push)"]);

    // Seat deny = host global deny floor U seat deny.
    expect(compiled.deny).toEqual(["command(rm -rf /)", "read_file(**/.env)", "mcp(broker/*)"]);

    // buildAntigravitySettingsJson ALWAYS emits all 3 arrays even when seatRules are absent.
    const settings = buildAntigravitySettingsJson({
      cwd: tmpDir,
      collectorScriptPath: "/opt/collector.cjs",
      sidecarPath: "/tmp/sidecar.json",
      openrigHome,
      homeDir,
    });
    const emittedPerms = settings.permissions as { allow: string[]; ask: string[]; deny: string[] };
    expect(Array.isArray(emittedPerms.allow)).toBe(true);
    expect(Array.isArray(emittedPerms.ask)).toBe(true);
    expect(Array.isArray(emittedPerms.deny)).toBe(true);
    expect(emittedPerms.allow).toEqual(baseline);
    expect(emittedPerms.ask).toEqual([]);
    expect(emittedPerms.deny).toEqual(["command(rm -rf /)", "read_file(**/.env)"]);
  });

  it("fails closed when global Antigravity settings.json is unreadable, malformed, or has invalid permissions.deny shape", async () => {
    const globalSettingsDir = path.join(homeDir, ".gemini", "antigravity-cli");
    const globalSettingsPath = path.join(globalSettingsDir, "settings.json");

    // Missing file (ENOENT) is treated as empty deny floor.
    expect(readGlobalAntigravityDenyFloor({ homeDir })).toEqual([]);

    // Injected I/O failure (EACCES) must fail closed.
    expect(() =>
      readGlobalAntigravityDenyFloor({
        homeDir,
        readFile: () => {
          const err = new Error("permission denied") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        },
      }),
    ).toThrow(/Cannot read global Antigravity settings/);

    // Malformed JSON must fail closed.
    fs.mkdirSync(globalSettingsDir, { recursive: true });
    fs.writeFileSync(globalSettingsPath, "{ malformed json", "utf-8");
    expect(() => readGlobalAntigravityDenyFloor({ homeDir })).toThrow(/Malformed global Antigravity settings/);

    // Invalid permissions.deny shape must fail closed.
    fs.writeFileSync(globalSettingsPath, JSON.stringify({ permissions: { deny: "command(rm -rf /)" } }), "utf-8");
    expect(() => readGlobalAntigravityDenyFloor({ homeDir })).toThrow(/Invalid permissions\.deny/);

    // Invalid entry inside permissions.deny must fail closed.
    fs.writeFileSync(globalSettingsPath, JSON.stringify({ permissions: { deny: ["command(rm -rf /)", 42] } }), "utf-8");
    expect(() => readGlobalAntigravityDenyFloor({ homeDir })).toThrow(/Invalid permissions\.deny\[1\]/);

    // Adapter launchHarness refuses launch cleanly instead of dropping the deny floor.
    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const tmux = {
      hasSession: vi.fn(async () => true),
      getPanePid: vi.fn(async () => 4000),
      getPaneCommand: vi.fn(async () => "zsh"),
      sendShellCommand,
      capturePaneContent: vi.fn(async () => ""),
    } as unknown as TmuxAdapter;
    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      stateRoot: path.join(openrigHome, "state", "antigravity"),
      openrigHome,
      homeDir,
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => path.join(tmpDir, "sidecar.json"),
    });
    const adapter = new AntigravityRuntimeAdapter({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      launcher,
      openrigHome,
      homeDir,
      resolveSeatIdentity: () => ({ rigId: "r1", rigName: "demo", logicalId: "core.lead" }),
    });
    const launchRes = await adapter.launchHarness(
      {
        id: "b1", nodeId: "n1", attachmentType: "tmux", tmuxSession: "lead@demo",
        tmuxWindow: null, tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null,
        updatedAt: "", cwd: tmpDir,
      },
      { name: "lead@demo" },
    );
    expect(launchRes.ok).toBe(false);
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("coordinates permissions.json replacement with audit persistence and isolates post-commit notification errors", () => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(db);
      const eventBus = new EventBus(db);
      const rig = rigRepo.createRig("demo");
      const node = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: tmpDir });
      const seat = { nodeId: node.id, rigId: rig.id, rigName: rig.name, logicalId: "core.lead", runtime: "antigravity" };
      const permsPath = antigravityPermissionsFilePath({ rigId: rig.id, logicalId: "core.lead" }, openrigHome);

      // Seed initial locked mode cleanly.
      const seed = applyAntigravitySetPermissions({
        db, eventBus, seat, mode: "locked", actor: "operator@host", reason: "initial", openrigHome,
      });
      expect(seed.ok).toBe(true);
      expect(readAntigravitySeatPermissions(permsPath)?.mode).toBe("locked");

      // Force audit persistence to fail when attempting full_bypass: file MUST stay locked (never full_bypass).
      const failingBus = {
        persistWithinTransaction: () => { throw new Error("audit write failed"); },
        notifySubscribers: vi.fn(),
      } as unknown as EventBus;
      const refused = applyAntigravitySetPermissions({
        db, eventBus: failingBus, seat, mode: "full_bypass", actor: "operator@host", reason: "escalate", openrigHome,
      });
      expect(refused).toMatchObject({ ok: false, code: "permission_selection_refused" });
      expect(readAntigravitySeatPermissions(permsPath)?.mode).toBe("locked");

      // A post-commit subscriber exception must NOT misreport a committed change as refused.
      const noisyBus = {
        persistWithinTransaction: (event: Parameters<EventBus["persistWithinTransaction"]>[0]) =>
          eventBus.persistWithinTransaction(event),
        notifySubscribers: () => { throw new Error("subscriber failed"); },
      } as unknown as EventBus;
      const committed = applyAntigravitySetPermissions({
        db, eventBus: noisyBus, seat, mode: "auto", actor: "operator@host", reason: "allow auto", openrigHome,
      });
      expect(committed.ok).toBe(true);
      expect(readAntigravitySeatPermissions(permsPath)?.mode).toBe("auto");
    } finally {
      db.close();
    }
  });

  it("persists authored antigravity_permissions and antigravity_mcp during PodRigInstantiator.instantiate() (rig up)", async () => {
    const db = createFullTestDb();
    try {
      const rigRoot = path.join(tmpDir, "pod-rig-root");
      const agentDir = path.join(rigRoot, "agents", "worker");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "agent.yaml"),
        [
          "name: worker",
          "version: '0.1'",
          "defaults:",
          "  runtime: antigravity",
          "profiles:",
          "  default: {}",
        ].join("\n"),
        "utf-8",
      );

      const rigRepo = new RigRepository(db);
      const podRepo = new PodRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const eventBus = new EventBus(db);
      const tmux = {
        createSession: vi.fn(async () => ({ ok: true as const })),
        hasSession: vi.fn(async () => true),
        killSession: vi.fn(async () => ({ ok: true as const })),
        listSessions: vi.fn(async () => []),
        listWindows: vi.fn(async () => []),
        listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: rigRoot, width: 80, height: 24, active: true }]),
        getPanePid: vi.fn(async () => 4100),
        getPaneCommand: vi.fn(async () => "agy"),
        sendText: vi.fn(async () => ({ ok: true as const })),
        sendKeys: vi.fn(async () => ({ ok: true as const })),
        capturePaneContent: vi.fn(async () => ""),
      } as unknown as TmuxAdapter;
      const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux });
      const startupOrchestrator = new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, sleep: async () => {} });

      const seenLaunchBindings: NodeBinding[] = [];
      const agyAdapter: RuntimeAdapter = {
        runtime: "antigravity",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async (binding) => {
          seenLaunchBindings.push(binding);
          return { ok: true };
        }),
      };

      const inst = new PodRigInstantiator({
        db,
        rigRepo,
        podRepo,
        sessionRegistry,
        eventBus,
        nodeLauncher,
        startupOrchestrator,
        fsOps: {
          readFile: (p: string) => fs.readFileSync(p, "utf-8"),
          exists: (p: string) => fs.existsSync(p),
        },
        adapters: { antigravity: agyAdapter },
        tmuxAdapter: tmux,
      });

      const yaml = RigSpecCodec.serialize({
        version: "0.2",
        name: "bootstrap-agy",
        pods: [
          {
            id: "core",
            label: "Core",
            members: [
              {
                id: "lead",
                agentRef: "local:agents/worker",
                profile: "default",
                runtime: "antigravity",
                cwd: rigRoot,
                permissionPolicy: "builtin:auto",
                antigravityMcp: "none",
                antigravityPermissions: { allow: ["command(npm test)"], ask: [], deny: ["mcp(broker/*)"] },
              },
            ],
            edges: [],
          },
        ],
        edges: [],
      });

      const result = await inst.instantiate(yaml, rigRoot);
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      const permsPath = antigravityPermissionsFilePath(
        { rigId: result.result.rigId, logicalId: "core.lead" },
        openrigHome,
      );
      const persisted = readAntigravitySeatPermissions(permsPath);
      expect(persisted?.mcp).toBe("none");
      expect(persisted?.rules).toEqual({ allow: ["command(npm test)"], ask: [], deny: ["mcp(broker/*)"] });

      expect(seenLaunchBindings).toHaveLength(1);
      expect(seenLaunchBindings[0]?.antigravityMcp).toBe("none");
      expect(seenLaunchBindings[0]?.antigravityPermissions).toEqual({
        allow: ["command(npm test)"],
        ask: [],
        deny: ["mcp(broker/*)"],
      });
    } finally {
      db.close();
    }
  });
});
