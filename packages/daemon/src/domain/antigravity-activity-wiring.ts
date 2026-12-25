// Composition of the Antigravity self-report rung for the daemon: process proof, sidecar reader and the path a reconciled
// hook edge is published through. startup.ts only decides that a seat runs Antigravity by asking `owns`.

import type Database from "better-sqlite3";
import { ANTIGRAVITY_RUNTIME } from "../adapters/antigravity-launch.js";
import { AntigravityLiveProcessProofs } from "../adapters/antigravity-process-proof.js";
import type { ActivityEvidence } from "./activity-taxonomy.js";
import type { AgentActivityStore } from "./agent-activity-store.js";
import { readAntigravitySelfReportEvidence } from "./antigravity-activity.js";
import type { ContextUsageStore } from "./context-usage-store.js";
import type { NativeProcessLister } from "./native-process-lineage.js";
import type { SeatIdentityStore } from "./seat-identity-store.js";
import type { SessionRegistry } from "./session-registry.js";
import type { AgentActivity } from "./types.js";

export interface AntigravitySelfReportWiring {
  owns(nodeId: string): boolean;
  /** Awaited once per activity sweep, before `read`. */
  prepare(sessionName: string, nodeId: string): Promise<void>;
  read(sessionName: string, nodeId: string): ActivityEvidence | null;
}

/** The getters are read per sweep: startup composes these services after the activity service that reads them. */
export function wireAntigravitySelfReport(deps: {
  db: Database.Database;
  tmux: { getPanePid(target: string): Promise<number | null> };
  identities: Pick<SeatIdentityStore, "getForNode">;
  sessionRegistry: () => SessionRegistry;
  activityStore: () => AgentActivityStore;
  contextUsageStore: () => ContextUsageStore | null;
  /** Feeds a hook the store has recorded to the oracle, as the hook route does. */
  publish: (hook: { seatNodeId: string; sessionName: string; runtime: string; activity: AgentActivity }) => void;
  listProcesses?: NativeProcessLister;
}): AntigravitySelfReportWiring {
  const runtimeOf = deps.db.prepare("SELECT runtime FROM nodes WHERE id = ?");
  const owns = (nodeId: string) => (runtimeOf.get(nodeId) as { runtime: string | null } | undefined)?.runtime === ANTIGRAVITY_RUNTIME;
  const proofs = new AntigravityLiveProcessProofs({
    tmux: deps.tmux,
    paneFor: (nodeId) => deps.sessionRegistry().getBindingForNode(nodeId)?.tmuxPane ?? null,
    listProcesses: deps.listProcesses,
  });
  return {
    owns,
    prepare: async (sessionName, nodeId) => { if (owns(nodeId)) await proofs.refresh(nodeId, sessionName); },
    read: (sessionName, seatNodeId) => {
      const sidecars = deps.contextUsageStore();
      if (!sidecars) return null;
      const registry = deps.sessionRegistry();
      const activityStore = deps.activityStore();
      return readAntigravitySelfReportEvidence({
        sessionName,
        seatNodeId,
        readSidecar: (session) => sidecars.readSidecar(session),
        sidecarPath: sidecars.getSidecarPath(sessionName),
        process: proofs.current(seatNodeId, sessionName),
        verdict: deps.identities.getForNode(seatNodeId),
        currentGeneration: registry.currentOccupantTenure(seatNodeId)?.generationUuid ?? null,
        isOccupantContinuedByAdoption: (nodeId, generation) => registry.isOccupantContinuedByAdoption(nodeId, generation),
        activityStore,
        publishHookEdge: (edge) => {
          const recorded = activityStore.recordHookEvent(edge);
          if (recorded.ok) deps.publish({ seatNodeId, sessionName, runtime: edge.runtime, activity: recorded.activity });
        },
      });
    },
  };
}
