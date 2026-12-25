import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { BUILT_IN_RUNTIMES, isCommunityHarnessRuntime } from "../src/domain/built-in-runtimes.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { verifyAntigravityRuntimeAvailable } from "../src/domain/rigspec-preflight.js";
import { SessionFingerprinter } from "../src/domain/session-fingerprinter.js";
import { resumeTypeForRuntime, validateResumeToken } from "../src/domain/resume-token-validation.js";
import { deriveResumeToken } from "../src/domain/resume-token-capture.js";
import { compactionBasisPercentage, ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import {
  KNOWN_EFFORT_LEVELS,
  emittedEffortFromArgv,
  readNativeEffort,
  unknownLevelWarning,
} from "../src/domain/seat-effort.js";
import { CurrentModelReader } from "../src/domain/model-divergence/current-model-reader.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { getNodeDetailWithContext, getNodeInventoryWithContext } from "../src/domain/node-inventory.js";
import { ANTIGRAVITY_STATUSLINE_SOURCE } from "../src/adapters/antigravity-launch.js";
import { ANTIGRAVITY_CONTEXT_SOURCE, ANTIGRAVITY_MODEL_SOURCE, observeAntigravityEffortReport } from "../src/domain/antigravity-telemetry.js";
import { modelObservation } from "../../cli/src/lib/model-observation.js";
import { compactNodeProjection } from "../../cli/src/commands/ps.js";
import { agyPane } from "./helpers/antigravity-seat.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import type { ExecFn } from "../src/adapters/tmux.js";

const CONV_ID = "e4332501-c5d6-44eb-a9f9-a131d0a4ab8a";

describe("Antigravity runtime registry, dual-percentage telemetry, effort, model reader, and additive node fields", () => {
  let db: Database.Database;
  let tmpDir: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-telemetry-test-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("registers antigravity in BUILT_IN_RUNTIMES, RuntimeVerifier, SessionFingerprinter, and resume token validation/capture", async () => {
    expect(BUILT_IN_RUNTIMES.has("antigravity")).toBe(true);
    expect(isCommunityHarnessRuntime("antigravity")).toBe(false);

    const exec = vi.fn(async (cmd: string) => {
      if (cmd === "agy --version") return "agy 1.6.4";
      throw new Error("not found");
    }) as unknown as ExecFn;
    const verifier = new RuntimeVerifier({ exec, db });
    const [verified] = await verifier.verifyAll(["antigravity"]);
    expect(verified).toMatchObject({ runtime: "antigravity", status: "verified", version: "1.6.4" });

    const preflightSpec = {
      pods: [{ members: [{ runtime: "antigravity" }] }],
    } as never;
    expect(await verifyAntigravityRuntimeAvailable(preflightSpec, exec)).toEqual([]);
    const missingExec = vi.fn(async () => { throw new Error("spawn agy ENOENT"); }) as unknown as ExecFn;
    const preflightErrors = await verifyAntigravityRuntimeAvailable(preflightSpec, missingExec);
    expect(preflightErrors).toHaveLength(1);
    expect(preflightErrors[0]).toContain("agy --version");

    const fingerprinter = new SessionFingerprinter({
      cmuxAdapter: { queryAgentPIDs: async () => ({ ok: false as const, error: "off" }) } as never,
      tmuxAdapter: { capturePaneContent: async () => "" } as never,
      fsExists: () => false,
    });
    const fp = await fingerprinter.fingerprint({
      tmuxSession: "lead@demo", tmuxWindow: "0", tmuxPane: "%1", pid: 4000, cwd: tmpDir, activeCommand: "/usr/local/bin/agy",
    });
    expect(fp.runtimeHint).toBe("antigravity");
    expect(fp.confidence).toBe("high");

    expect(resumeTypeForRuntime("antigravity")).toBe("antigravity_id");
    expect(validateResumeToken("antigravity", CONV_ID)).toEqual({
      ok: true,
      resumeType: "antigravity_id",
      token: CONV_ID,
    });

    const freshCapture = await deriveResumeToken(
      { runtime: "antigravity", sessionName: "lead@demo" },
      {
        contextUsageStore: {
          readSidecar: () => ({
            ok: true,
            data: { conversation_id: CONV_ID, sampled_at: "2026-12-25T10:05:00.000Z", source: ANTIGRAVITY_STATUSLINE_SOURCE },
          }),
        },
        antigravityProcessStartedAt: async () => "2026-12-25T10:04:00.000Z",
      },
    );
    expect(freshCapture).toEqual({ outcome: "captured", resumeType: "antigravity_id", token: CONV_ID });

    const staleCapture = await deriveResumeToken(
      { runtime: "antigravity", sessionName: "lead@demo" },
      {
        contextUsageStore: {
          readSidecar: () => ({
            ok: true,
            data: { conversation_id: CONV_ID, sampled_at: "2026-12-25T10:03:00.000Z", source: ANTIGRAVITY_STATUSLINE_SOURCE },
          }),
        },
        antigravityProcessStartedAt: async () => "2026-12-25T10:04:00.000Z",
      },
    );
    expect(staleCapture).toEqual({ outcome: "skipped", reason: "stale_sidecar" });
  });

  it("normalizes antigravity_statusline dual percentages (full-window usedPercentage + 512k ceiling compactionUsedPercentage) and polls via ContextMonitor", async () => {
    const repo = new RigRepository(db);
    const rig = repo.createRig("demo");
    const node = repo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: tmpDir });
    const registry = new SessionRegistry(db);
    registry.registerClaimedSession(node.id, "lead@demo", "adopt", "gen-1");
    registry.updateBinding(node.id, { tmuxSession: "lead@demo", tmuxWindow: "0", tmuxPane: "%1" });

    const store = new ContextUsageStore(db, {
      stateDir: tmpDir,
      // Ensure runnerObservations does not hijack built-in antigravity reads.
      runnerObservations: { getRunnerObservation: () => ({ report: null, reason: "no_data" }) } as never,
    });

    const sidecarPath = store.getSidecarPath("lead@demo");
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(sidecarPath, JSON.stringify({
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      session_id: CONV_ID,
      conversation_id: CONV_ID,
      session_name: "lead@demo",
      occupant_generation: "gen-1",
      transcript_path: `/tmp/brain/${CONV_ID}/.system_generated/logs/transcript_full.jsonl`,
      model: { id: "gemini-4-neon-high", effort: "high" },
      cli_version: "1.6.4",
      agent_state: "idle",
      tool_confirmation_pending: false,
      context_window: {
        total_input_tokens: 36220,
        total_output_tokens: 399,
        context_window_size: 1048576,
        used_percentage: 7.07421875,
        remaining_percentage: 92.92578125,
      },
      sampled_at: nowIso,
    }), "utf8");

    const normalized = store.readAndNormalize("lead@demo");
    expect(normalized).toMatchObject({
      availability: "known",
      source: ANTIGRAVITY_CONTEXT_SOURCE,
      usedPercentage: 3, // Math.round(36220 / 1048576 * 100)
      remainingPercentage: 97,
      compactionUsedPercentage: 7.07421875,
      contextWindowSize: 1048576,
      totalInputTokens: 36220,
      transcriptPath: `/tmp/brain/${CONV_ID}/.system_generated/logs/transcript_full.jsonl`,
      sessionId: CONV_ID,
      occupantGeneration: "gen-1",
    });
    expect(compactionBasisPercentage(normalized)).toBe(7.07421875);

    const monitor = new ContextMonitor(db, store);
    await monitor.pollOnce();

    const persisted = store.getForNode(node.id, "lead@demo");
    expect(persisted).toMatchObject({
      availability: "known",
      source: ANTIGRAVITY_CONTEXT_SOURCE,
      usedPercentage: 3,
      remainingPercentage: 97,
      compactionUsedPercentage: 7.07421875,
      transcriptPath: `/tmp/brain/${CONV_ID}/.system_generated/logs/transcript_full.jsonl`,
    });
  });

  it("supports Antigravity effort levels, argv extraction, and sidecar native effort reading", () => {
    expect(KNOWN_EFFORT_LEVELS.antigravity).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(unknownLevelWarning("antigravity", "xhigh")).toBeUndefined();
    expect(unknownLevelWarning("antigravity", "turbo")).toContain("Antigravity");

    expect(emittedEffortFromArgv("antigravity", ["agy", "--no-server", "--model", "gemini-4-neon", "--effort", "xhigh"]))
      .toEqual({ flag: "present", value: "xhigh" });
    expect(emittedEffortFromArgv("antigravity", ["agy", "--no-server", "--effort=medium"]))
      .toEqual({ flag: "present", value: "medium" });
    expect(emittedEffortFromArgv("antigravity", ["agy", "--no-server", "--model", "gemini-4-neon-high"]))
      .toEqual({ flag: "none" });

    const sidecarPath = path.join(tmpDir, "effort-sidecar.json");
    const lstart = "Fri Dec 25 10:00:00 2026";
    const startMs = Date.parse(lstart);
    fs.writeFileSync(sidecarPath, JSON.stringify({
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      model: { id: "gemini-4-neon", effort: "xhigh" },
      sampled_at: new Date(startMs + 5000).toISOString(),
    }), "utf8");
    expect(readNativeEffort("antigravity", sidecarPath, lstart)).toMatchObject({
      state: "observed",
      value: "xhigh",
      source: "Antigravity statusLine sidecar",
      outcome: "recorded",
    });

    // Reject stale sidecar predating process start.
    fs.writeFileSync(sidecarPath, JSON.stringify({
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      model: { id: "gemini-4-neon", effort: "low" },
      sampled_at: new Date(startMs - 5000).toISOString(),
    }), "utf8");
    expect(readNativeEffort("antigravity", sidecarPath, lstart)).toMatchObject({ state: "not_verified" });
  });

  it("observes Antigravity model via CurrentModelReader and exposes additive effort + cliVersion in node inventory and rig ps", async () => {
    const repo = new RigRepository(db);
    const rig = repo.createRig("demo");
    const node = repo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: tmpDir, model: "gemini-4-neon-high" });
    const claudeNode = repo.addNode(rig.id, "core.peer", { runtime: "claude-code", cwd: tmpDir });
    const registry = new SessionRegistry(db);
    registry.registerClaimedSession(node.id, "lead@demo", "adopt", "gen-1");
    registry.updateBinding(node.id, { tmuxSession: "lead@demo", tmuxWindow: "0", tmuxPane: "%1" });
    registry.registerClaimedSession(claudeNode.id, "peer@demo", "adopt", "gen-c1");
    registry.updateBinding(claudeNode.id, { tmuxSession: "peer@demo", tmuxWindow: "0", tmuxPane: "%2" });

    const store = new ContextUsageStore(db, { stateDir: tmpDir });
    const sidecarPath = store.getSidecarPath("lead@demo");
    fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
    const nowMs = Date.now() + 5_000;
    const sampledAt = new Date(nowMs - 500).toISOString();
    const processStartedAt = new Date(nowMs - 2_000).toISOString();

    fs.writeFileSync(sidecarPath, JSON.stringify({
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      session_id: CONV_ID,
      conversation_id: CONV_ID,
      session_name: "lead@demo",
      occupant_generation: "gen-1",
      model: { id: "gemini-4-neon-high", effort: "high" },
      cli_version: "1.6.4",
      agent_state: "idle",
      sampled_at: sampledAt,
    }), "utf8");

    const processes = [
      { pid: 7000, ppid: 1, pgid: 7000, tpgid: 7001, command: "-zsh", executableName: "zsh", startedAt: new Date(nowMs - 10_000).toISOString() },
      { pid: 7001, ppid: 7000, pgid: 7001, tpgid: 7001, command: "agy --no-server", executableName: "agy", startedAt: processStartedAt },
    ];
    const census = new ProcessCensus({ list: async () => processes });
    const reader = new CurrentModelReader({
      sessions: registry,
      identities: new SeatIdentityStore(db),
      context: store,
      codexRollout: () => null,
      piRunner: () => ({ state: null, reason: "missing" } as never),
      census,
      native: {
        getPanePid: async () => 7000,
        listProcesses: async () => processes,
        readThreadIdByPid: async () => undefined,
      },
      now: () => nowMs,
    });

    const obs = await reader.observe({
      nodeId: node.id,
      canonicalSessionName: "lead@demo",
      runtime: "antigravity",
      sessionStatus: "running",
    });
    expect(obs).toEqual({
      status: "observed",
      model: "gemini-4-neon-high",
      source: ANTIGRAVITY_MODEL_SOURCE,
      observedAt: sampledAt,
      generation: "gen-1",
      reason: null,
    });
    expect(modelObservation(obs, true)).toEqual(obs);

    // Node inventory & node detail attach additive observed effort + cliVersion for antigravity only.
    const inventory = getNodeInventoryWithContext(db, rig.id, store);
    const agyEntry = inventory.find((e) => e.logicalId === "core.lead")!;
    const claudeEntry = inventory.find((e) => e.logicalId === "core.peer")!;
    expect(agyEntry.effort).toBe("high");
    expect(agyEntry.cliVersion).toBe("1.6.4");
    expect(claudeEntry.cliVersion).toBeUndefined();

    const detail = getNodeDetailWithContext(db, rig.id, "core.lead", store)!;
    expect(detail.effort).toBe("high");
    expect(detail.cliVersion).toBe("1.6.4");

    // Compact projection preserves observed effort & cliVersion for rig ps --json.
    const [compactAgy, compactClaude] = compactNodeProjection([
      { ...agyEntry, modelObservation: obs } as never,
      claudeEntry as never,
    ]);
    expect(compactAgy?.effort).toBe("high");
    expect(compactAgy?.cliVersion).toBe("1.6.4");
    expect(compactAgy?.modelObservation).toEqual(["gemini-4-neon-high", ANTIGRAVITY_MODEL_SOURCE, sampledAt]);
    expect(compactClaude).not.toHaveProperty("cliVersion");

    // Foreign occupant generation sidecar is never attached to the current occupant.
    fs.writeFileSync(sidecarPath, JSON.stringify({
      source: ANTIGRAVITY_STATUSLINE_SOURCE,
      session_id: CONV_ID,
      conversation_id: CONV_ID,
      session_name: "lead@demo",
      occupant_generation: "gen-retired",
      model: { id: "gemini-4-neon-low", effort: "low" },
      cli_version: "1.5.0",
      agent_state: "idle",
      sampled_at: sampledAt,
    }), "utf8");
    const inventoryForeign = getNodeInventoryWithContext(db, rig.id, store);
    const agyForeign = inventoryForeign.find((e) => e.logicalId === "core.lead")!;
    expect(agyForeign.effort).toBeNull();
    expect(agyForeign.cliVersion).toBeUndefined();
  });

  it("answers effort from the one sample whose ownership it verified, never a second read (P2-2)", async () => {
    const startedAt = "2026-12-25T10:00:00.000Z";
    const sample = (generation: string, effort: string) => ({ source: "antigravity_statusline", session_name: "lead@demo", occupant_generation: generation,
      model: { id: "gemini-4-neon", effort }, sampled_at: "2026-12-25T10:00:05.000Z" });
    // The file is replaced by another occupant's sample right after the verified read.
    const readSidecar = vi.fn().mockReturnValueOnce({ ok: true, data: sample("gen-1", "high") }).mockReturnValue({ ok: true, data: sample("gen-2", "max") });
    const report = (read: typeof readSidecar) => observeAntigravityEffortReport({
      nodeId: "n1", sessionName: "lead@demo", target: "%1", saved: { effective: "high" } as never,
      tmux: { getPanePid: async () => 1000 }, listProcesses: async () => agyPane(startedAt),
      transcripts: { readSidecar: read }, currentGeneration: () => "gen-1", isContinuedByAdoption: () => false,
      snapshotState: () => "same", currentResumeToken: () => null,
    });
    expect((await report(readSidecar)).observed).toMatchObject({ state: "observed", value: "high" });
    expect(readSidecar).toHaveBeenCalledTimes(1);
    expect((await report(readSidecar)).observed).toMatchObject({ state: "not_verified" });
  });
});
