import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { ANTIGRAVITY_STATUSLINE_SOURCE, AntigravitySeatLauncher } from "../src/adapters/antigravity-launch.js";
import { defaultAntigravityProjectionFsOps } from "../src/adapters/antigravity-projection.js";
import {
  AntigravityInPlaceRestart,
  type AntigravityRestartTarget,
  type InPlaceAntigravityLauncher,
} from "../src/adapters/antigravity-restart-in-place.js";
import { AntigravityRuntimeAdapter } from "../src/adapters/antigravity-runtime-adapter.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AGY_CONVERSATION_ID, AGY_DRAFT_SCREEN, AGY_IDLE_SCREEN, agyPane, createAgyConversationDb, shellPane } from "./helpers/antigravity-seat.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const SEAT = "lead@demo";
const OLD_START = "2026-12-25T11:59:00.000Z";
const APPLIED = { runtime: "antigravity", axis: "permission", state: "observed", value: "accept-edits", reason: "emitted_launch_arguments" } as const;

describe("Antigravity in-place restart stops nothing it can't prove safe to stop", () => {
  let db: Database.Database;
  let registry: SessionRegistry;
  let dir: string;
  let home: string;
  let workDir: string;
  let conversationDb: string;
  let target: AntigravityRestartTarget;
  let nowMs: number;
  let rows: NativeProcessRow[];
  let screen: string | null;
  let sidecar: Record<string, unknown> | null;
  let remainOnExit: string;
  let onList: () => void;
  let launcher: InPlaceAntigravityLauncher;
  let relaunch: ReturnType<typeof vi.fn>;
  let signalPid: ReturnType<typeof vi.fn>;
  let signalPane: ReturnType<typeof vi.fn>;
  let restarter: AntigravityInPlaceRestart;

  const sample = (fields: Record<string, unknown> = {}) => ({ source: ANTIGRAVITY_STATUSLINE_SOURCE, conversation_id: AGY_CONVERSATION_ID,
    session_name: SEAT, occupant_generation: "gen-1", agent_state: "idle", tool_confirmation_pending: false,
    sampled_at: new Date(nowMs).toISOString(), ...fields });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-restart-"));
    home = path.join(dir, "home");
    workDir = path.join(dir, "work");
    fs.mkdirSync(home); fs.mkdirSync(workDir);
    conversationDb = createAgyConversationDb(home, AGY_CONVERSATION_ID, workDir);
    db = createAllMigrationsTestDb();
    registry = new SessionRegistry(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("demo");
    const node = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: workDir });
    const session = registry.registerClaimedSession(node.id, SEAT, "launch", "gen-1");
    registry.updateBinding(node.id, { tmuxSession: SEAT, tmuxWindow: "0", tmuxPane: "%1" });
    registry.updateResumeToken(session.id, "antigravity_id", AGY_CONVERSATION_ID, "hook");

    nowMs = Date.parse("2026-12-25T12:00:00.000Z");
    rows = agyPane(OLD_START);
    screen = AGY_IDLE_SCREEN;
    sidecar = sample();
    remainOnExit = "off";
    onList = () => {};
    signalPid = vi.fn(async () => { rows = shellPane(); return { ok: true as const }; });
    signalPane = vi.fn(async () => { rows = []; return { ok: true as const }; });
    relaunch = vi.fn(async () => {
      nowMs += 1_000;
      rows = agyPane(new Date(nowMs).toISOString(), { agyPid: 2002 });
      sidecar = sample();
      return { ok: true as const, resumeToken: AGY_CONVERSATION_ID, resumeType: "antigravity_id" };
    });
    launcher = {
      homeDir: home,
      readSidecar: () => sidecar as never,
      prepareRestart: vi.fn(async () => ({ ok: true as const, command: "agy", core: "agy", agentName: "openrig-lead", settingsPath: "/s.json", appliedLaunch: APPLIED, warnings: [] })),
      sendRestartCommand: relaunch as never,
      verifyRestartInPane: relaunch as never,
    };
    const direct = () => rows.length > 0 && rows[0]!.executableName === "agy";
    restarter = new AntigravityInPlaceRestart({
      db, sessionRegistry: registry, eventBus: new EventBus(db),
      tmux: {
        listPanes: async () => [{ id: "%1", active: true, width: 120, height: 40 }],
        getPanePid: async () => rows[0]?.pid ?? 1000,
        getPaneCommand: async () => rows.length > 1 || direct() ? "agy" : "zsh",
        getDefaultShell: async () => "/bin/zsh",
        getSessionEnv: async () => null,
        signalPid,
        signalPaneProcess: signalPane,
        isPaneDead: async () => rows.length === 0,
        respawnPane: vi.fn(async () => ({ ok: true })),
        setRemainOnExit: async (_p: string, on: boolean) => { remainOnExit = on ? "on" : "off"; return { ok: true }; },
        getPaneLocalOption: async () => remainOnExit,
        restorePaneOption: async (_p: string, _o: string, value: string | null) => { remainOnExit = value ?? "off"; return { ok: true }; },
        capturePaneContent: async () => { if (screen === null) throw new Error("capture failed"); return screen; },
      } as never,
      antigravity: launcher,
      listProcesses: async () => { onList(); return rows; },
      timing: { pollMs: 1, timeoutMs: 20, sleep: async () => { nowMs += 5; } },
      now: () => new Date(nowMs),
      homeDir: home,
    });
    target = {
      seat: { rigId: rig.id, rigName: "demo", logicalId: "core.lead", nodeId: node.id },
      sessionId: session.id,
      sessionName: SEAT,
      saved: { model: null, effort: null, posture: null },
      binding: { id: "b", nodeId: node.id, attachmentType: "tmux", tmuxSession: SEAT, tmuxWindow: "0", tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null,
        updatedAt: "", cwd: workDir, launchGeneration: "gen-1" },
    };
  });

  afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const run = async () => {
    const plan = await restarter.plan(target);
    if (!plan.ok) return plan;
    return restarter.execute(target, { reason: "refresh", operator: "op", seenStartedSeq: restarter.latestStartedSeq(target.seat.nodeId), fingerprint: plan.fingerprint });
  };
  const nothingStopped = () => {
    expect(signalPid).not.toHaveBeenCalled();
    expect(signalPane).not.toHaveBeenCalled();
    expect(relaunch).not.toHaveBeenCalled();
    expect(registry.launchFence(target.seat.nodeId)).toBeNull();
    expect(remainOnExit).toBe("off");
  };
  const makeDirect = () => { rows = [{ ...agyPane(OLD_START)[1]!, pid: 1001, ppid: 1 }]; };

  it("restarts a seat that is proven idle twice over, and publishes the replacement to the fence", async () => {
    expect(await run()).toMatchObject({ ok: true, outcome: "restarted", newProcess: { pid: 2002 } });
    expect(registry.launchFence(target.seat.nodeId)).toMatchObject({ state: "required", process: { pid: 2002 } });
  });

  describe("P1-8: both an empty readable composer and a matching idle sidecar", () => {
    it("refuses a failed pane capture beside an idle sidecar", async () => {
      screen = null;
      expect(await run()).toMatchObject({ ok: false, code: "not_idle" });
      nothingStopped();
    });

    it.each([
      ["another conversation", { conversation_id: "11111111-2222-4333-8444-555555555555" }],
      ["another occupant", { occupant_generation: "gen-0" }],
      ["an earlier process", { sampled_at: "2026-12-25T11:00:00.000Z" }],
      ["a working agent", { agent_state: "working" }],
      ["a pending confirmation", { tool_confirmation_pending: true }],
      ["no session", { session_name: undefined }],
      ["another session", { session_name: "other@demo" }],
      ["idleness an hour ago", { sampled_at: "2026-12-25T11:00:00.000Z" }],
    ])("refuses an idle pane whose sidecar reports %s", async (_name, fields) => {
      sidecar = sample(fields);
      expect(await run()).toMatchObject({ ok: false, code: "not_idle" });
      sidecar = null;
      expect(await run()).toMatchObject({ ok: false, code: "not_idle" });
      nothingStopped();
    });

    it.each(["shell_backed", "direct_native"])("looks again after preparing the command (%s)", async (shape) => {
      if (shape === "direct_native") makeDirect();
      const changes: Array<() => void> = [
        () => { screen = AGY_DRAFT_SCREEN; },
        () => { sidecar = sample({ agent_state: "working" }); },
        () => { rows = rows.map((row) => row.executableName === "agy" ? { ...row, startedAt: "2026-12-25T11:59:30.000Z" } : row); },
        () => { fs.renameSync(conversationDb, `${conversationDb}.moved`); },
      ];
      for (const change of changes) {
        const before = { rows, screen, sidecar };
        vi.mocked(launcher.prepareRestart).mockImplementation(async (_b, opts) => {
          if (opts.preview === false) change();
          return { ok: true, command: "agy", core: "agy", agentName: "openrig-lead", settingsPath: "/s.json", appliedLaunch: APPLIED, warnings: [] };
        });
        expect(await run()).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("Nothing was stopped") });
        nothingStopped();
        ({ rows, screen, sidecar } = before);
      }
    });

    it.each(["shell_backed", "direct_native"])("sees what changes while the process is being proven (%s)", async (shape) => {
      if (shape === "direct_native") makeDirect();
      const changes: Array<() => void> = [
        () => { screen = AGY_DRAFT_SCREEN; },
        () => { sidecar = sample({ agent_state: "working" }); },
        () => { sidecar = sample({ session_name: undefined }); },
        () => { sidecar = sample({ sampled_at: new Date(nowMs - 11 * 60_000).toISOString() }); },
      ];
      for (const change of changes) {
        const before = { screen, sidecar };
        let prepared = false;
        vi.mocked(launcher.prepareRestart).mockImplementation(async (_b, opts) => {
          if (opts.preview === false) prepared = true;
          return { ok: true, command: "agy", core: "agy", agentName: "openrig-lead", settingsPath: "/s.json", appliedLaunch: APPLIED, warnings: [] };
        });
        let samples = 0;
        // The proof's second look at the process table, the last thing awaited before the screen is read again.
        onList = () => { if (prepared && ++samples === 2) change(); };
        expect(await run()).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("Nothing was stopped") });
        expect(samples).toBe(2);
        onList = () => {};
        nothingStopped();
        ({ screen, sidecar } = before);
      }
    });

    it("refuses a day-old idle sidecar of a process that has run for longer", async () => {
      rows = agyPane("2026-12-23T12:00:00.000Z");
      sidecar = sample({ sampled_at: "2026-12-24T12:00:00.000Z" });
      expect(await run()).toMatchObject({ ok: false, code: "not_idle", message: expect.stringContaining("not recent") });
      nothingStopped();
    });

    it("doesn't relaunch once the conversation can no longer be resumed", async () => {
      signalPid.mockImplementation(async () => { rows = shellPane(); fs.rmSync(conversationDb); return { ok: true }; });
      expect(await run()).toMatchObject({ ok: true, outcome: "incomplete", message: expect.stringContaining("nothing was relaunched") });
      expect(relaunch).not.toHaveBeenCalled();
      expect(registry.launchFence(target.seat.nodeId)).toMatchObject({ state: "pending" });
    });
  });

  describe("P1-4: the process it signals", () => {
    it.each([
      ["suspended", () => agyPane(OLD_START, { state: "T", foreground: false }), "agy_suspended"],
      ["in the background", () => agyPane(OLD_START, { foreground: false }), "agy_not_foreground"],
      ["one of two", () => [...agyPane(OLD_START), { ...agyPane(OLD_START)[1]!, pid: 1002 }], "ambiguous_agy_processes"],
    ])("refuses an agy that is %s", async (_name, pane, reason) => {
      rows = pane();
      expect(await run()).toMatchObject({ ok: false, code: "resume_binding_unverified", detail: { process: reason } });
      nothingStopped();
    });

    it("stops nothing while the agy's run state can't be read", async () => {
      rows = agyPane(OLD_START, { state: null });
      expect(await run()).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("agy_state_unreadable") });
      nothingStopped();
    });

    it("never kills a PID whose process already exited", async () => {
      signalPid.mockImplementation(async (_pid: number, signal: string) => {
        if (signal === "TERM") rows = [{ ...shellPane()[0]!, executableName: "zsh" }, { ...agyPane(OLD_START)[1]!, startedAt: "2026-12-25T12:00:01.000Z", command: "vim", executableName: "vim" }];
        return { ok: true };
      });
      expect(await run()).toMatchObject({ ok: true, outcome: "native_unknown" });
      expect(signalPid.mock.calls.map((call) => call[1])).toEqual(["TERM"]);
    });
  });

  describe("P1-9: no fence, no restart", () => {
    it.each(["shell_backed", "direct_native"])("stops nothing when the fence can't be recorded (%s)", async (shape) => {
      if (shape === "direct_native") makeDirect();
      const enter = vi.spyOn(registry, "enterLaunchFence").mockImplementation(() => { throw new Error("database is locked"); });
      expect(await run()).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("database is locked") });
      enter.mockReturnValue(null);
      expect(await run()).toMatchObject({ ok: true, outcome: "not_started" });
      enter.mockRestore();
      nothingStopped();
    });
  });

  describe("P2-1: a wrapped relaunch is built for the shell that will run it", () => {
    const withWrapper = (wrapper: string) => {
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin, { recursive: true });
      for (const name of ["wrap", "agy", "rig"]) fs.writeFileSync(path.join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
      const env: Record<string, string> = { OPENRIG_NODE_ID: target.seat.nodeId, OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: "antigravity", OPENRIG_OCCUPANT_GENERATION: "gen-1" };
      // The pane's foreground is the agy about to be replaced, exactly as tmux reports it.
      const tmux = { getSessionEnv: async (_s: string, key: string) => env[key], getPaneCommand: async () => "agy", listPanes: async () => [{ id: "%1", active: true }] } as never;
      const fsOps = defaultAntigravityProjectionFsOps();
      const openrigHome = path.join(dir, "openrig");
      const seatLauncher = new AntigravitySeatLauncher({ tmux, fsOps, stateRoot: path.join(openrigHome, "state", "antigravity"), openrigHome, homeDir: home,
        collectorScriptPath: "/collector.cjs", contextSidecarPath: (name) => path.join(dir, `${name}.json`),
        seatLaunchEnvironment: new SeatLaunchEnvironment(tmux, { PATH: bin, OPENRIG_HOME: openrigHome }, dir, path.join(bin, "rig")) });
      target.binding.launchWrapper = [wrapper, "--"];
      const adapter = new AntigravityRuntimeAdapter({ tmux, fsOps, launcher: seatLauncher, openrigHome, homeDir: home });
      launcher.prepareRestart = adapter.prepareRestart.bind(adapter);
    };

    it("sends the wrapped agy, not a refusal", async () => {
      withWrapper("wrap");
      expect(await run()).toMatchObject({ ok: true, outcome: "restarted" });
      const command = relaunch.mock.calls[0]![1] as string;
      expect(command).toMatch(/\/bin\/wrap' '--' .*agy/);
      expect(command).toContain(`'--conversation' '${AGY_CONVERSATION_ID}'`);
      expect(command).not.toContain("; false");
    });

    it("stops nothing when the wrapped command can't be prepared", async () => {
      withWrapper("missing-wrapper");
      expect(await run()).toMatchObject({ ok: true, outcome: "not_started", message: expect.stringContaining("could not be prepared") });
      nothingStopped();
    });
  });
});
