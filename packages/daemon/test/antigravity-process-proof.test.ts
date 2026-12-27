import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { verifyAntigravityForegroundProcess } from "../src/adapters/antigravity-pane-classifier.js";
import {
  AntigravityLiveProcessProofs,
  nearestAntigravityIn,
  proveAntigravityPaneProcess,
  selectForegroundAntigravityProcess,
} from "../src/adapters/antigravity-process-proof.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { agyPane, shellPane } from "./helpers/antigravity-seat.js";

const STARTED = "2026-12-25T10:00:00.000Z";
const tmux = { getPanePid: async () => 1000, getPaneCommand: async () => "zsh" };

describe("Antigravity foreground process proof (P1-4)", () => {
  it("proves the pane's one foreground agy and its chain", async () => {
    const proof = await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses: async () => agyPane(STARTED) });
    expect(proof).toMatchObject({ ok: true, panePid: 1000, process: { pid: 1001, startedAt: STARTED } });
    expect(proof.ok && proof.chain.map((row) => row.pid)).toEqual([1000, 1001]);
  });

  it.each(["T", "t", "T+"])("refuses an agy in state %s, even one that still holds the terminal", async (state) => {
    for (const foreground of [true, false]) {
      expect(await verifyAntigravityForegroundProcess({ target: "%1", tmux, listProcesses: async () => agyPane(STARTED, { state, foreground }) }))
        .toMatchObject({ ok: false, reason: "agy_suspended" });
    }
  });

  it("refuses a background agy under a foreground shell", async () => {
    expect(await verifyAntigravityForegroundProcess({ target: "%1", tmux, listProcesses: async () => agyPane(STARTED, { foreground: false }) }))
      .toMatchObject({ ok: false, reason: "agy_not_foreground" });
  });

  it("refuses an agy whose own wrapper is suspended", () => {
    const rows = agyPane(STARTED);
    rows[1]!.ppid = 1500;
    rows.push({ pid: 1500, ppid: 1000, pgid: 1001, tpgid: 1001, command: "op run -- agy", executableName: "op", startedAt: STARTED, state: "T" });
    expect(selectForegroundAntigravityProcess(rows, 1000)).toEqual({ ok: false, reason: "agy_suspended" });
  });

  it("selects the foreground agy beside a suspended lower PID, and refuses two foreground ones", () => {
    const older = { ...agyPane(STARTED, { agyPid: 900, state: "T" })[1]!, tpgid: 1001 } satisfies NativeProcessRow;
    expect(selectForegroundAntigravityProcess([...agyPane(STARTED), older], 1000)).toMatchObject({ ok: true, process: { pid: 1001 } });

    const twin: NativeProcessRow = { ...agyPane(STARTED)[1]!, pid: 1002 };
    expect(selectForegroundAntigravityProcess([...agyPane(STARTED), twin], 1000)).toEqual({ ok: false, reason: "ambiguous_agy_processes" });
  });

  it("refuses missing evidence: no process group, no start time, no pane root", () => {
    const [shell, agy] = agyPane(STARTED) as [NativeProcessRow, NativeProcessRow];
    expect(selectForegroundAntigravityProcess([shell, { ...agy, pgid: undefined, tpgid: undefined }], 1000)).toMatchObject({ ok: false, reason: "agy_not_foreground" });
    expect(selectForegroundAntigravityProcess([shell, { ...agy, startedAt: undefined }], 1000)).toMatchObject({ ok: false, reason: "agy_start_time_unreadable" });
    expect(selectForegroundAntigravityProcess([agy], 1000)).toMatchObject({ ok: false, reason: "pane_root_missing" });
    expect(selectForegroundAntigravityProcess(shellPane(), 1000)).toMatchObject({ ok: false, reason: "no_agy_process" });
  });

  it("refuses a process that is replaced between its two samples, a reused PID included", async () => {
    const listProcesses = vi.fn<() => Promise<NativeProcessRow[]>>()
      .mockResolvedValueOnce(agyPane(STARTED))
      .mockResolvedValue(agyPane("2026-12-25T10:05:00.000Z"));
    expect(await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses })).toEqual({ ok: false, reason: "process_changed" });
  });

  it("skips the secondary ps state probe when the primary process table already carries macOS states", async () => {
    const readStates = vi.fn(async () => new Map([[1000, "Ss"], [1001, "S+"]]));
    const rows = agyPane(STARTED);
    rows[0]!.state = "Ss";
    rows[1]!.state = "S+";
    const proof = await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses: async () => rows, readStates });
    expect(proof).toMatchObject({ ok: true, panePid: 1000, process: { pid: 1001, state: "S+" } });
    expect(readStates).not.toHaveBeenCalled();
  });

  it("uses the run state read separately where the process table has none (macOS)", async () => {
    const readStates = vi.fn(async () => new Map([[1000, "Ss"], [1001, "T+"]]));
    const listProcesses = async () => agyPane(STARTED, { state: null });
    expect(await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses, readStates }))
      .toEqual({ ok: false, reason: "agy_suspended" });
    expect(readStates).toHaveBeenCalledWith([1000, 1001]);
    readStates.mockResolvedValue(new Map([[1000, "Ss"], [1001, "S+"]]));
    expect(await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses, readStates })).toMatchObject({ ok: true, process: { pid: 1001 } });
  });

  it("refuses a run state that is missing, unreadable or unrecognized", async () => {
    const listProcesses = async () => agyPane(STARTED, { state: null });
    const unread: Array<() => Promise<ReadonlyMap<number, string>>> = [
      async () => new Map(), async () => new Map([[1000, "Ss"]]), async () => { throw new Error("ps failed"); }];
    for (const readStates of unread) {
      expect(await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses, readStates })).toEqual({ ok: false, reason: "agy_state_unreadable" });
    }
    expect(await proveAntigravityPaneProcess({ target: "%1", tmux, listProcesses: async () => agyPane(STARTED, { state: "?" }) }))
      .toEqual({ ok: false, reason: "agy_suspended" });
  });

  it.skipIf(process.platform === "win32")("reads the real run state by default, whichever lister supplied the table", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const rows: NativeProcessRow[] = [{ ...agyPane(STARTED, { state: null })[1]!, pid: child.pid!, ppid: 1, pgid: child.pid!, tpgid: child.pid! }];
      const prove = () => proveAntigravityPaneProcess({ target: "%1", tmux: { getPanePid: async () => child.pid! }, listProcesses: async () => rows });
      await vi.waitFor(async () => expect(await prove()).toMatchObject({ ok: true }), 5_000);
      child.kill("SIGSTOP");
      await vi.waitFor(async () => expect(await prove()).toEqual({ ok: false, reason: "agy_suspended" }), 5_000);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("tells a hook's own agy from one that exited and one that can't be seen", () => {
    const rows = [...agyPane(STARTED), { pid: 1100, ppid: 1001, command: "node relay.cjs", startedAt: STARTED }, { pid: 1200, ppid: 1, command: "node relay.cjs" }];
    expect(nearestAntigravityIn(rows, 1100)).toEqual({ pid: 1001, startedAt: STARTED });
    expect(nearestAntigravityIn(rows, 1200)).toBeNull();
    expect(nearestAntigravityIn(rows, 9999)).toBeUndefined();
  });

  it("answers activity reads only from a recent proof for the same session", async () => {
    let now = 1_000_000;
    let rows = agyPane(STARTED);
    const proofs = new AntigravityLiveProcessProofs({ tmux, paneFor: () => "%1", listProcesses: async () => rows, now: () => now });
    expect(proofs.current("n1", "lead@demo")).toBeNull();
    await proofs.refresh("n1", "lead@demo");
    expect(proofs.current("n1", "lead@demo")).toEqual({ pid: 1001, startedAt: STARTED });
    expect(proofs.current("n1", "other@demo")).toBeNull();
    now += 6_000;
    expect(proofs.current("n1", "lead@demo")).toBeNull();
    rows = shellPane();
    await proofs.refresh("n1", "lead@demo");
    expect(proofs.current("n1", "lead@demo")).toBeNull();
  });
});
