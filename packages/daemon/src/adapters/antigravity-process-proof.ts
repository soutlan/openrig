// The one proof that a tmux pane is running a seat's `agy`: a unique, live, foreground process chain.
// Delivery, activity (self-report), telemetry, launch readiness and in-place restart all select through here, so a
// suspended or background `agy` under a foreground shell can never authorize typing, reporting idle or signalling.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  listNativeProcessesOrThrow,
  type NativeProcessLister,
  type NativeProcessRow,
} from "../domain/native-process-lineage.js";

const execFileAsync = promisify(execFile);

export type AntigravityProcessRow = Pick<NativeProcessRow, "pid" | "ppid" | "command"> & Partial<NativeProcessRow>;

/** A process identity that survives PID reuse. */
export interface AntigravityProcessIdentity {
  pid: number;
  startedAt: string;
}

export type AntigravityProcessRejection =
  | "pane_root_missing"
  | "no_agy_process"
  | "agy_not_foreground"
  | "agy_suspended"
  | "ambiguous_agy_processes"
  | "agy_start_time_unreadable";

export type AntigravityProcessSelection<T extends AntigravityProcessRow> =
  | { ok: true; process: T & { startedAt: string }; /** From the pane's root to `process`, inclusive. */ chain: T[] }
  | { ok: false; reason: AntigravityProcessRejection };

function executableBaseName(token: string): string {
  return (token.split(/[\\/]/).pop() ?? token).toLowerCase().replace(/\.exe$/, "");
}

/** Whether a process table row is an Antigravity CLI (`agy`) process that still exists (zombies don't). */
export function isAntigravityProcessRow(row: Pick<NativeProcessRow, "command"> & Partial<NativeProcessRow>): boolean {
  if (row.state?.startsWith("Z")) return false;
  if (row.executableName && executableBaseName(row.executableName) === "agy") return true;
  const firstArg = row.argv?.[0] ?? row.command.trim().split(/\s+/, 1)[0] ?? "";
  return executableBaseName(firstArg) === "agy";
}

/** Running, sleeping or idle. A stopped (`T`, `t`), zombie, dead or unrecognized state can't be taken to read input. */
const LIVE_STATE = /^[RSDIU]/;

/** A state that was read and isn't a live one. An unread state is left to `proveAntigravityPaneProcess`, which reads it. */
function cannotRun(row: AntigravityProcessRow): boolean {
  return row.state !== undefined && !LIVE_STATE.test(row.state);
}

/** The pane's terminal belongs to `row`'s process group. Windows has no process groups; there the lineage is the proof. */
function ownsTerminal(row: AntigravityProcessRow, root: AntigravityProcessRow): boolean {
  if (row.platform === "win32") return true;
  return row.pgid !== undefined && row.pgid > 0 && row.pgid === row.tpgid && root.tpgid === row.pgid;
}

/**
 * Select the pane's one live foreground `agy` from a single process-table sample. Suspended, background and zombie
 * processes are never candidates, two foreground `agy` processes are ambiguous, and missing evidence (no process group,
 * no start time) refuses rather than guesses.
 */
export function selectForegroundAntigravityProcess<T extends AntigravityProcessRow>(
  rows: readonly T[],
  panePid: number,
): AntigravityProcessSelection<T> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const root = byPid.get(panePid);
  if (!root) return { ok: false, reason: "pane_root_missing" };

  const chainTo = (row: T): T[] | null => {
    const chain: T[] = [];
    const seen = new Set<number>();
    for (let current: T | undefined = row; current && !seen.has(current.pid); current = byPid.get(current.ppid)) {
      seen.add(current.pid);
      chain.unshift(current);
      if (current.pid === panePid) return chain;
    }
    return null;
  };

  let rejection: AntigravityProcessRejection = "no_agy_process";
  const live: Array<{ process: T; chain: T[] }> = [];
  for (const row of rows) {
    if (!isAntigravityProcessRow(row)) continue;
    const chain = chainTo(row);
    if (!chain) continue;
    if (chain.some(cannotRun)) { rejection = "agy_suspended"; continue; }
    if (!ownsTerminal(row, root)) { if (rejection === "no_agy_process") rejection = "agy_not_foreground"; continue; }
    live.push({ process: row, chain });
  }
  if (live.length === 0) return { ok: false, reason: rejection };
  if (live.length > 1) return { ok: false, reason: "ambiguous_agy_processes" };
  const { process, chain } = live[0]!;
  if (!process.startedAt) return { ok: false, reason: "agy_start_time_unreadable" };
  return { ok: true, process: process as T & { startedAt: string }, chain };
}

export function sameAntigravityProcess(
  a: { pid: number; startedAt?: string | null },
  b: { pid: number; startedAt?: string | null },
): boolean {
  return a.pid === b.pid && !!a.startedAt && a.startedAt === b.startedAt;
}

export type AntigravityPaneProof =
  | { ok: true; panePid: number; process: NativeProcessRow & { startedAt: string }; chain: NativeProcessRow[] }
  | {
      ok: false;
      reason: AntigravityProcessRejection | "agy_state_unreadable" | "pane_pid_unavailable" | "process_table_unavailable" | "pane_pid_changed" | "process_changed";
    };

export type AntigravityTransientProbeReason =
  | "agy_state_unreadable"
  | "pane_pid_unavailable"
  | "process_table_unavailable";

const TRANSIENT_PROBE_REASONS: ReadonlySet<string> = new Set<AntigravityTransientProbeReason>([
  "agy_state_unreadable",
  "pane_pid_unavailable",
  "process_table_unavailable",
]);

/** Whether a failed Antigravity process proof reflects a transient probe failure (e.g. `ps` / tmux read timeout under
 *  load) rather than positive evidence that `agy` is missing, backgrounded, or suspended. */
export function isTransientAntigravityProbeReason(reason: string): reason is AntigravityTransientProbeReason {
  return TRANSIENT_PROBE_REASONS.has(reason);
}

/** Fallback state reader used only when an injected/custom process lister omits `state`. Primary `/proc` (Linux) and
 *  `ps` (macOS/BSD) reads already include `state`, so this spawns nothing on the normal path. */
async function readProcessStates(pids: readonly number[]): Promise<Map<number, string>> {
  const { stdout } = await execFileAsync("ps", ["-o", "pid=,state=", "-p", pids.join(",")], { encoding: "utf-8", timeout: 5_000 });
  return new Map(stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    return match ? [[Number(match[1]), match[2]!] as [number, string]] : [];
  }));
}

/**
 * Prove the pane's `agy` across two samples: the same pane root, the same process (PID and start time), and still the
 * unique foreground chain on the second look, with every process in that chain in a live run state. Any unreadable
 * observation refuses, an unknown run state included, whichever lister supplied the table. Windows has no run states.
 */
export async function proveAntigravityPaneProcess(input: {
  target: string;
  tmux: { getPanePid(target: string): Promise<number | null> };
  listProcesses?: NativeProcessLister;
  expectedPanePid?: number | null;
  readStates?: (pids: readonly number[]) => Promise<ReadonlyMap<number, string>>;
}): Promise<AntigravityPaneProof> {
  const list = input.listProcesses ?? listNativeProcessesOrThrow;

  const sample = async (): Promise<AntigravityPaneProof> => {
    const panePid = await input.tmux.getPanePid(input.target).catch(() => null);
    if (!panePid) return { ok: false, reason: "pane_pid_unavailable" };
    if (input.expectedPanePid != null && panePid !== input.expectedPanePid) return { ok: false, reason: "pane_pid_changed" };
    let rows: NativeProcessRow[];
    try {
      rows = await list();
    } catch {
      return { ok: false, reason: "process_table_unavailable" };
    }
    const selected = selectForegroundAntigravityProcess(rows, panePid);
    return selected.ok ? { ok: true, panePid, process: selected.process, chain: selected.chain } : selected;
  };

  const first = await sample();
  if (!first.ok) return first;
  const second = await sample();
  if (!second.ok) return second;
  if (second.panePid !== first.panePid) return { ok: false, reason: "pane_pid_changed" };
  if (!sameAntigravityProcess(first.process, second.process)) return { ok: false, reason: "process_changed" };

  const unread = second.chain.filter((row) => row.platform !== "win32" && !row.state).map((row) => row.pid);
  if (unread.length > 0) {
    const states = await (input.readStates ?? readProcessStates)(unread).catch(() => null);
    const read = unread.map((pid) => states?.get(pid));
    if (read.some((state) => state && !LIVE_STATE.test(state))) return { ok: false, reason: "agy_suspended" };
    if (read.some((state) => !state)) return { ok: false, reason: "agy_state_unreadable" };
  }
  return second;
}

/**
 * The nearest `agy` above `pid` (a hook's own process). Null only when the whole chain was read up to init with no `agy`
 * in it (the hook's `agy` exited); undefined when the table can't say.
 */
export function nearestAntigravityIn(
  rows: readonly AntigravityProcessRow[],
  pid: number,
): AntigravityProcessIdentity | null | undefined {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  let current = byPid.get(pid);
  if (!current) return undefined;
  for (let hop = 0; hop < 16; hop++) {
    if (current.ppid <= 1) return null;
    const parent = byPid.get(current.ppid);
    if (!parent) return undefined;
    current = parent;
    if (isAntigravityProcessRow(current)) {
      return current.startedAt ? { pid: current.pid, startedAt: current.startedAt } : undefined;
    }
  }
  return undefined;
}

/**
 * Per-seat live-process proof for synchronous activity readers. `refresh` is awaited once per activity sweep; `current`
 * answers only from a proof taken for the same session within `maxAgeMs`, so a proof never outlives its sweep by much.
 */
export class AntigravityLiveProcessProofs {
  private readonly proofs = new Map<string, { sessionName: string; process: AntigravityProcessIdentity; atMs: number }>();

  constructor(private readonly deps: {
    tmux: { getPanePid(target: string): Promise<number | null> };
    /** The seat's exact bound pane; null when the seat has none, which leaves it unproven. */
    paneFor: (nodeId: string) => string | null;
    listProcesses?: NativeProcessLister;
    now?: () => number;
    maxAgeMs?: number;
  }) {}

  async refresh(nodeId: string, sessionName: string): Promise<void> {
    const target = this.deps.paneFor(nodeId);
    const proof = target
      ? await proveAntigravityPaneProcess({ target, tmux: this.deps.tmux, listProcesses: this.deps.listProcesses }).catch(() => null)
      : null;
    if (!proof?.ok) {
      this.proofs.delete(nodeId);
      return;
    }
    this.proofs.set(nodeId, {
      sessionName,
      process: { pid: proof.process.pid, startedAt: proof.process.startedAt },
      atMs: (this.deps.now ?? Date.now)(),
    });
  }

  current(nodeId: string, sessionName: string): AntigravityProcessIdentity | null {
    const proof = this.proofs.get(nodeId);
    if (!proof || proof.sessionName !== sessionName) return null;
    return (this.deps.now ?? Date.now)() - proof.atMs <= (this.deps.maxAgeMs ?? 5_000) ? proof.process : null;
  }
}
