import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { AntigravitySeatLauncher } from "../src/adapters/antigravity-launch.js";
import { defaultAntigravityProjectionFsOps } from "../src/adapters/antigravity-projection.js";
import { AntigravityRuntimeAdapter } from "../src/adapters/antigravity-runtime-adapter.js";
import {
  antigravityPermissionsFilePath,
  readAntigravitySeatPermissions,
  resolveAntigravitySwitchPermission,
  writeAntigravitySeatPermissions,
  type AntigravityPermissionMode,
} from "../src/domain/antigravity-permissions.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { SeatRuntimeSwitchService } from "../src/domain/seat-runtime-switch-service.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SuccessorSessionLauncher } from "../src/domain/successor-session-launcher.js";
import { AGY_CONVERSATION_ID, AGY_IDLE_SCREEN, agyPane, shellPane } from "./helpers/antigravity-seat.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@demo";
const COLLECTOR = path.resolve(import.meta.dirname, "../assets/antigravity-statusline-context.cjs");

describe("Switching a seat to Antigravity", () => {
  let db: Database.Database;
  let dir: string;
  let openrigHome: string;
  let registry: SessionRegistry;
  let rigRepo: RigRepository;
  let eventBus: EventBus;
  let discoveryRepo: DiscoveryRepository;
  let rigId: string;
  let nodeId: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-switch-"));
    openrigHome = path.join(dir, "openrig");
    fs.mkdirSync(path.join(dir, "home"));
    fs.mkdirSync(path.join(dir, "work"));
    db = createAllMigrationsTestDb();
    eventBus = new EventBus(db);
    registry = new SessionRegistry(db);
    rigRepo = new RigRepository(db);
    discoveryRepo = new DiscoveryRepository(db);
    rigId = rigRepo.createRig("demo").id;
    nodeId = rigRepo.addNode(rigId, "core.lead", { runtime: "claude-code", cwd: path.join(dir, "work"), model: "claude-sonnet-4-6" }).id;
    registry.registerClaimedSession(nodeId, SEAT, "launch", "gen-1");
    registry.updateBinding(nodeId, { tmuxSession: SEAT, tmuxWindow: "0", tmuxPane: "%1" });
  });

  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it("P1-1: a staged successor proves readiness from the canonical sidecar its real collector writes, before and after the swap", async () => {
    const sidecars = path.join(openrigHome, "context-usage");
    const sidecarPath = (session: string) => path.join(sidecars, `${session}.json`);
    const staging = "openrig-switch-01test";
    let rows: NativeProcessRow[] = shellPane();
    let environment: Record<string, string> = {};
    let settingsPath = "";
    // agy itself: runs the statusLine command from its --settings file, in the environment its tmux session was created with.
    const renderStatusLine = () => {
      const { statusLine } = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { statusLine: { command: string } };
      execFileSync("/bin/sh", ["-c", statusLine.command], {
        env: { PATH: process.env.PATH, OPENRIG_HOME: path.join(dir, "no-daemon"), ...environment },
        input: JSON.stringify({ conversation_id: AGY_CONVERSATION_ID, agent_state: "idle", tool_confirmation_pending: false, version: "1.6.4" }),
      });
    };
    const tmux = {
      createSession: vi.fn(async (_name: string, _cwd: string, env: Record<string, string>) => { environment = env; return { ok: true as const }; }),
      listPanes: async () => [{ id: "%2", active: true }],
      getDefaultShell: async () => "/bin/zsh",
      getPanePid: async () => 1000,
      getPaneCommand: async () => rows.length > 1 ? "agy" : "zsh",
      hasSession: async () => true,
      capturePaneContent: async () => AGY_IDLE_SCREEN,
      sendShellCommand: vi.fn(async (target: string, command: string) => {
        expect(target).toBe(staging);
        settingsPath = /'--settings' '([^']+)'/.exec(command)![1]!;
        rows = agyPane(new Date(Date.now() - 2_000).toISOString());
        renderStatusLine();
        return { ok: true as const };
      }),
    };
    const fsOps = defaultAntigravityProjectionFsOps();
    const home = path.join(dir, "home");
    const launcher = new AntigravitySeatLauncher({ tmux: tmux as never, fsOps, stateRoot: path.join(openrigHome, "state", "antigravity"), openrigHome, homeDir: home,
      collectorScriptPath: COLLECTOR, contextSidecarPath: sidecarPath, nodeExecutable: process.execPath, listProcesses: async () => rows, pollMs: 5, maxWaitMs: 1_000 });
    const adapter = new AntigravityRuntimeAdapter({ tmux: tmux as never, fsOps, launcher, openrigHome, homeDir: home, listProcesses: async () => rows,
      resolveSeatIdentity: () => ({ rigId, logicalId: "core.lead", rigName: "demo" }) });
    const staged = await new SuccessorSessionLauncher(tmux as never, discoveryRepo, { runtimeAdapters: { antigravity: adapter }, readinessTimeoutMs: 50, sleep: async () => {} })
      .stageSuccessor({ node: { id: nodeId, runtime: "antigravity", cwd: path.join(dir, "work") }, stagingSession: staging, canonicalSession: SEAT,
        occupantGeneration: "gen-2", onPaneCreated: () => {}, staged: { prepare: async () => [] } });

    expect(staged).toMatchObject({ ok: true, resumeToken: AGY_CONVERSATION_ID });
    expect(environment.OPENRIG_SESSION_NAME).toBe(SEAT);
    expect(fs.readdirSync(sidecars)).toEqual([`${SEAT}.json`]);
    expect(JSON.parse(fs.readFileSync(sidecarPath(SEAT), "utf8"))).toMatchObject({ session_name: SEAT, occupant_generation: "gen-2" });

    // Committed: the pane is the canonical session's now, and the same process keeps publishing where the seat is read.
    fs.rmSync(sidecarPath(SEAT));
    renderStatusLine();
    const committed = { id: "b", nodeId, attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%2", cwd: path.join(dir, "work"), launchGeneration: "gen-2" } as unknown as NodeBinding;
    expect(await adapter.checkReady(committed, { resumeToken: AGY_CONVERSATION_ID })).toEqual({ ready: true });
    // Another seat's sidecar is still refused.
    expect(await adapter.checkReady({ ...committed, tmuxSession: "other@demo" })).toMatchObject({ ready: false });
  });

  describe("P1-10: the target's complete permission policy is resolved before staging", () => {
    let launched: NodeBinding | undefined;
    let afterLaunch: () => void;
    let service: SeatRuntimeSwitchService;
    const file = () => antigravityPermissionsFilePath({ rigId, logicalId: "core.lead" }, openrigHome);
    const store = (mode: AntigravityPermissionMode) => {
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      writeAntigravitySeatPermissions(file(), { schema: "openrig.antigravity-permissions/v1", mode, rules: { allow: [], ask: [], deny: ["command(rm)"] } });
    };
    const policy = (table: "nodes" | "rigs", ref: string) => db.prepare(`UPDATE ${table} SET permission_policy = ? WHERE id = ?`).run(ref, table === "nodes" ? nodeId : rigId);
    const runtimeOf = () => (db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string }).runtime;

    beforeEach(() => {
      launched = undefined;
      afterLaunch = () => {};
      const adapter: Partial<RuntimeAdapter> = {
        runtime: "antigravity",
        project: async () => ({ projected: [], skipped: [], failed: [] }),
        deliverStartup: async () => ({ delivered: 0, failed: [] }),
        launchHarness: async (binding) => { launched = binding; afterLaunch(); return { ok: true, resumeToken: AGY_CONVERSATION_ID, resumeType: "antigravity_id" }; },
        checkReady: async () => ({ ready: true }),
      };
      const ok = async () => ({ ok: true as const });
      service = new SeatRuntimeSwitchService({ db, rigRepo, sessionRegistry: registry, discoveryRepo, eventBus, openrigHome, confirmPollMs: 5, sleep: async () => {},
        runtimeAdapters: { antigravity: adapter as RuntimeAdapter },
        tmuxAdapter: {
          listPanes: async (session: string) => [{ id: session === SEAT ? "%1" : "%2", active: true, width: 120, height: 40 }],
          listWindows: async () => [{ index: 0, name: "main", active: true }],
          getDefaultShell: async () => "/bin/zsh", getPaneCommand: async () => "zsh", getSessionEnv: async () => null,
          capturePaneScreen: async () => AGY_IDLE_SCREEN, capturePaneContent: async () => AGY_IDLE_SCREEN,
          probeSession: async () => ({ state: "present" }), isPaneDead: async () => true, finishLaunchBinding: () => {},
          createSession: ok, sendKeys: ok, swapRuntimeSwitchPanes: ok, setRuntimeSwitchEnvironment: ok, setSessionEnv: ok, setRemainOnExit: ok, signalPaneProcess: ok, killSession: ok,
          sendText: async (session: string) => {
            const row = db.prepare("SELECT id, successor_generation FROM seat_runtime_switches WHERE staging_session = ?").get(session) as { id: string; successor_generation: string } | undefined;
            if (row) service.confirm({ seatRef: "core-lead@demo", switchId: row.id, note: "ready", actorSession: SEAT, generation: row.successor_generation });
            return { ok: true };
          },
        } as never });
    });

    const move = (permissionMode?: string) => service.setRuntime({ seatRef: SEAT, runtime: "antigravity", reason: "move", confirmTimeoutMs: 2_000, ...(permissionMode ? { permissionMode } : {}) });

    it.each(["rigs", "nodes"] as const)("keeps an inherited builtin:locked locked (%s)", async (table) => {
      policy(table, "builtin:locked");
      expect(await move()).toMatchObject({ ok: true, permission: { mode: "inherit", source: "member_or_rig_policy" } });
      expect(launched).toMatchObject({ permissionMode: "locked", launchPosture: "floor" });
    });

    it("prefers the member's policy over the rig's", () => {
      policy("rigs", "builtin:yolo");
      policy("nodes", "builtin:locked");
      const node = { id: nodeId, rigId, logicalId: "core.lead" };
      expect(resolveAntigravitySwitchPermission(db, node, null, openrigHome)).toMatchObject({ permissionMode: "locked", launchPosture: "floor" });
      policy("nodes", "builtin:auto");
      expect(resolveAntigravitySwitchPermission(db, node, null, openrigHome)).toMatchObject({ permissionMode: "auto", launchPosture: "auto" });
      policy("nodes", "builtin:yolo");
      expect(resolveAntigravitySwitchPermission(db, node, null, openrigHome)).toMatchObject({ permissionMode: "bypass", launchPosture: "full_bypass" });
    });

    it("lets an explicit inherit override a stale stored mode at launch, and clears it on commit", async () => {
      store("yolo");
      policy("rigs", "builtin:locked");
      expect(await move("inherit")).toMatchObject({ ok: true });
      expect(launched).toMatchObject({ permissionMode: "locked", launchPosture: "floor", antigravityPermissions: { deny: ["command(rm)"] } });
      const saved = readAntigravitySeatPermissions(file());
      expect(saved?.mode).toBeUndefined();
      expect(saved?.rules?.deny).toEqual(["command(rm)"]);

      // With no policy, inherit is accept-edits, passed concretely so the adapter can't fall back to the stored mode.
      db.prepare("UPDATE rigs SET permission_policy = NULL WHERE id = ?").run(rigId);
      store("yolo");
      expect(resolveAntigravitySwitchPermission(db, { id: nodeId, rigId, logicalId: "core.lead" }, "inherit", openrigHome))
        .toMatchObject({ mode: "inherit", permissionMode: "accept-edits", launchPosture: "floor" });
    });

    it("launches with, reports and keeps the seat's stored mode when none is asked for", async () => {
      store("auto");
      policy("rigs", "builtin:locked");
      expect(await move()).toMatchObject({ ok: true, permission: { mode: "auto", source: "kept" } });
      expect(launched).toMatchObject({ permissionMode: "auto", launchPosture: "auto" });
      expect(readAntigravitySeatPermissions(file())).toMatchObject({ mode: "auto" });
    });

    it("refuses before staging when the stored record is unreadable", async () => {
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      fs.writeFileSync(file(), "{ not json");
      expect(await move("auto")).toMatchObject({ ok: false, code: "invalid_runtime_settings" });
      expect(launched).toBeUndefined();
    });

    it("doesn't report success when the mode can't be saved: the seat stays where it was", async () => {
      afterLaunch = () => { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), "{ corrupted meanwhile"); };
      expect(await move("auto")).toMatchObject({ ok: false, code: "runtime_switch_failed", message: expect.stringContaining("permission mode couldn't be saved") });
      expect(runtimeOf()).toBe("claude-code");
    });

    it("puts the mode file back when the commit fails after saving it", async () => {
      store("locked");
      const persist = eventBus.persistWithinTransaction.bind(eventBus);
      vi.spyOn(eventBus, "persistWithinTransaction").mockImplementation((event) => {
        if (event.type === "seat.runtime_changed") throw new Error("disk full");
        return persist(event);
      });
      const notify = vi.spyOn(eventBus, "notifySubscribers");
      expect(await move("auto")).toMatchObject({ ok: false, code: "runtime_switch_failed" });
      expect(readAntigravitySeatPermissions(file())).toMatchObject({ mode: "locked" });
      expect(notify.mock.calls.some(([event]) => event.type === "node.permissions_changed")).toBe(false);
      expect(runtimeOf()).toBe("claude-code");
    });
  });
});
