// Single composition entrypoint for Antigravity runtime wiring in startup.ts.
// Keeps startup.ts limited to a thin delegation hook.

import os from "node:os";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import type { TmuxAdapter } from "./tmux.js";
import type { SeatLaunchEnvironment } from "../domain/seat-launch-environment.js";
import { launchExecutable } from "../domain/seat-launch-environment.js";
import { durableNodeExecutable } from "../domain/durable-node-executable.js";
import { contextUsageDirectory, telemetrySidecarPath } from "../domain/telemetry-state-paths.js";
import {
  AntigravitySeatLauncher,
  observeAntigravityPaneStartedAt,
} from "./antigravity-launch.js";
import { AntigravityRuntimeAdapter } from "./antigravity-runtime-adapter.js";
import { AntigravityResumeAdapter } from "./antigravity-resume.js";
import { defaultAntigravityProjectionFsOps, type AntigravitySeatIdentity } from "./antigravity-projection.js";

export interface WireAntigravityRuntimeDeps {
  openrigHome: string;
  tmuxAdapter: TmuxAdapter;
  seatLaunchEnvironment: SeatLaunchEnvironment;
  db?: Pick<Database.Database, "prepare">;
  launchPath?: string;
  boundPaneForSession?: (session: string) => string | null;
  collectorScriptPath?: string;
  homeDir?: string;
}

export interface WiredAntigravityRuntime {
  launcher: AntigravitySeatLauncher;
  adapter: AntigravityRuntimeAdapter;
  resume: AntigravityResumeAdapter;
  processStartedAt: (sessionName: string) => Promise<string | null>;
}

function makeSeatIdentityResolver(db?: Pick<Database.Database, "prepare">): ((nodeId: string) => AntigravitySeatIdentity | null) | undefined {
  if (!db) return undefined;
  return (nodeId: string) => {
    try {
      const row = db.prepare(
        "SELECT n.rig_id AS rigId, n.logical_id AS logicalId, r.name AS rigName FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?",
      ).get(nodeId) as { rigId?: string; logicalId?: string; rigName?: string } | undefined;
      if (!row?.rigId || !row?.logicalId) return null;
      return { rigId: row.rigId, logicalId: row.logicalId, rigName: row.rigName ?? null };
    } catch {
      return null;
    }
  };
}

function makeSeatIdentityBySessionResolver(db?: Pick<Database.Database, "prepare">): ((sessionName: string) => AntigravitySeatIdentity | null) | undefined {
  if (!db) return undefined;
  return (sessionName: string) => {
    try {
      const row = db.prepare(
        "SELECT n.rig_id AS rigId, n.logical_id AS logicalId, r.name AS rigName FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id WHERE s.session_name = ? ORDER BY s.created_at DESC LIMIT 1",
      ).get(sessionName) as { rigId?: string; logicalId?: string; rigName?: string } | undefined;
      if (!row?.rigId || !row?.logicalId) return null;
      return { rigId: row.rigId, logicalId: row.logicalId, rigName: row.rigName ?? null };
    } catch {
      return null;
    }
  };
}

export function wireAntigravityRuntime(deps: WireAntigravityRuntimeDeps): WiredAntigravityRuntime {
  const fsOps = defaultAntigravityProjectionFsOps();

  const collectorScriptPath = deps.collectorScriptPath
    ?? nodePath.resolve(import.meta.dirname, "../../assets/antigravity-statusline-context.cjs");
  const nodeExecutable = durableNodeExecutable();
  const homeDir = deps.homeDir ?? process.env.HOME ?? os.homedir();
  const resolveSeatIdentity = makeSeatIdentityResolver(deps.db);
  const resolveSeatIdentityBySession = makeSeatIdentityBySessionResolver(deps.db);

  const launcher = new AntigravitySeatLauncher({
    tmux: deps.tmuxAdapter,
    fsOps,
    stateRoot: nodePath.join(deps.openrigHome, "state", "antigravity"),
    openrigHome: deps.openrigHome,
    homeDir,
    collectorScriptPath,
    contextSidecarPath: (sessionName) => telemetrySidecarPath(contextUsageDirectory(deps.openrigHome), sessionName),
    seatLaunchEnvironment: deps.seatLaunchEnvironment,
    resolveAgyExecutable: () =>
      deps.launchPath ? launchExecutable("agy", deps.launchPath, process.cwd()) : undefined,
    nodeExecutable,
  });

  const adapter = new AntigravityRuntimeAdapter({
    tmux: deps.tmuxAdapter,
    fsOps,
    launcher,
    openrigHome: deps.openrigHome,
    nodeExecutable,
    resolveSeatIdentity,
    resolveSeatIdentityBySession,
    boundPaneForSession: deps.boundPaneForSession,
    homeDir,
  });

  const resume = new AntigravityResumeAdapter(launcher, {
    homeDir,
    openrigHome: deps.openrigHome,
    nodeExecutable,
    resolveSeatIdentity,
  });

  const processStartedAt = (sessionName: string) =>
    observeAntigravityPaneStartedAt({ target: sessionName, tmux: deps.tmuxAdapter });

  return { launcher, adapter, resume, processStartedAt };
}
