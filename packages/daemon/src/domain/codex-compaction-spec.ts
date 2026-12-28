import * as fs from "node:fs";
import * as path from "node:path";
import { shellQuote } from "../adapters/shell-quote.js";
import { codexCompactEvidenceSince } from "./codex-compact-evidence.js";
import type { CompactionRuntimeSpec, DurableRecapInspection } from "./compaction-runtime-spec.js";
import { RECAP_FILENAME, resolveSeatRecapDirectory } from "./context-packs/seat-recap-store.js";
import { validateMarkdownAddressability } from "./markdown-address.js";
import { postCompactExtraSetting } from "./managed-restore-read-access.js";
import { parseSessionName } from "./session-name.js";
import type { SettingsStore } from "./user-settings/settings-store.js";

const RECAP_DRAFT_FILENAME = "RECAP-DRAFT.md";

/**
 * Safely resolve the canonical durable recap path (`<topology.root>/rigs/<rig>/seats/<seat>/RECAP.md`)
 * for a seat, without following symlinks. Returns null when the session name is not canonical or unsafe.
 */
export function resolveCodexDurableRecapPath(
  sessionName: string,
  settingsStore: SettingsStore,
): { recapPath: string; rigDir: string; seatDir: string } | null {
  const parsed = parseSessionName(sessionName);
  if (parsed.kind !== "canonical") return null;
  let topologyRoot: string;
  try {
    topologyRoot = String(settingsStore.resolveOne("topology.root").value);
  } catch {
    return null;
  }
  if (!topologyRoot || !path.isAbsolute(topologyRoot)) return null;
  const rigsDir = path.join(topologyRoot, "rigs");
  const rigDir = path.join(rigsDir, parsed.rig);
  try {
    // When rigDir already exists, reuse the canonical SeatRecapStore segment + symlink check.
    if (fs.existsSync(rigDir)) {
      const seatDir = resolveSeatRecapDirectory({ topologyRoot, rig: parsed.rig, seat: parsed.member });
      return { recapPath: path.join(seatDir, RECAP_FILENAME), rigDir, seatDir };
    }
  } catch {
    return null;
  }
  // Validate segments with the same strict regex SeatRecapStore enforces before touching the tree.
  const segmentOk = (seg: string) => seg !== "." && seg !== ".." && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(seg);
  if (!segmentOk(parsed.rig) || !segmentOk(parsed.member)) return null;
  const seatDir = path.join(rigDir, "seats", parsed.member);
  return { recapPath: path.join(seatDir, RECAP_FILENAME), rigDir, seatDir };
}

/** Ensure `<topology.root>/rigs/<rig>` exists (without following symlinks) so `rig context recap-write` succeeds on fresh rigs. */
function ensureTopologyRigDirectory(rigDir: string): void {
  const rigsDir = path.dirname(rigDir);
  const topologyRoot = path.dirname(rigsDir);
  for (const dir of [topologyRoot, rigsDir, rigDir]) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      try { fs.mkdirSync(dir); } catch { return; }
    }
  }
}

/** Read a regular (non-symlink) recap file safely. */
function readRegularRecapFile(filePath: string): { ok: true; content: string } | { ok: false; detail: string } {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, detail: code === "ENOENT" ? "recap file does not exist" : `recap unreadable (${code ?? "error"})` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { ok: false, detail: "recap path is a symlink or not a regular file" };
  }
  try {
    const content = fs.readFileSync(filePath, "utf8");
    if (!content.trim()) return { ok: false, detail: "recap file is empty" };
    return { ok: true, content };
  } catch (error) {
    return { ok: false, detail: `recap unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
}

/** Verify the published durable recap matches this exact preparation attempt and active conversation. */
export function verifyCodexDurableRecap(input: {
  recapPath: string;
  marker: string;
  attemptId: string;
  sessionName: string;
  occupantGeneration: string | null;
  sessionId: string | null | undefined;
  currentSessionId?: string | null;
}): boolean {
  if (input.occupantGeneration === null) return false;
  const expectedConversation = input.sessionId?.trim();
  if (!expectedConversation) return false;
  if (input.currentSessionId && input.currentSessionId.trim() !== expectedConversation) return false;
  const file = readRegularRecapFile(input.recapPath);
  if (!file.ok) return false;
  const trimmed = file.content.trimEnd();
  if (!trimmed.endsWith(input.marker)) return false;
  const authoredBody = trimmed.slice(0, trimmed.length - input.marker.length).trim();
  if (!authoredBody) return false;
  // Re-parse the marker payload to double-check attempt + conversation binding.
  const match = /^<!-- openrig-compaction-complete (\{.*\}) -->$/.exec(input.marker.trim());
  if (!match) return false;
  try {
    const meta = JSON.parse(match[1]!) as {
      attemptId?: unknown;
      session?: unknown;
      occupantGeneration?: unknown;
      conversationId?: unknown;
    };
    if (
      meta.attemptId !== input.attemptId
      || meta.session !== input.sessionName
      || meta.occupantGeneration !== input.occupantGeneration
      || meta.conversationId !== expectedConversation
    ) {
      return false;
    }
  } catch {
    return false;
  }
  if (validateMarkdownAddressability(file.content).length > 0) return false;
  return true;
}

/** Inspect durable recap storage right before post-compaction recovery. */
export function inspectCodexDurableRecap(input: {
  sessionName: string;
  mapPath: string;
  marker: string;
  settingsStore: SettingsStore;
}): DurableRecapInspection {
  const resolved = resolveCodexDurableRecapPath(input.sessionName, input.settingsStore);
  const recapPath = resolved?.recapPath ?? input.mapPath;
  const file = readRegularRecapFile(recapPath);
  if (!file.ok) {
    return { path: recapPath, exists: false, matchesAttempt: false, detail: file.detail };
  }
  const matchesAttempt = Boolean(input.marker) && file.content.trimEnd().endsWith(input.marker);
  return {
    path: recapPath,
    exists: true,
    matchesAttempt,
    ...(!matchesAttempt ? { detail: "durable recap exists but predates or does not carry this preparation attempt's marker" } : {}),
  };
}

/** Build the Codex pre-compaction preparation prompt. */
export function buildCodexPreCompactPrepPrompt(input: {
  sessionName: string;
  usedPercentage: number | null;
  sampledAt?: string | null;
  thresholdPercent: number;
  tokenReason?: string;
  preCompactInstruction?: string | null;
  overflowCompactInstruction?: string | null;
  attemptId: string;
  mapPath: string;
  draftPath?: string;
  marker: string;
  mode: "automatic" | "manual";
  deadlineAt: number | null;
  constructedAt: number;
  sessionId?: string | null;
}): string {
  const draftTarget = input.draftPath ?? input.mapPath;
  const pieces = input.mode === "manual"
    ? [
      "OpenRig manual compaction preparation was requested for this Codex seat.",
      input.deadlineAt !== null
        ? `Preparation deadline: ${new Date(input.deadlineAt).toISOString()} (UTC); ${Math.max(0, input.deadlineAt - input.constructedAt)} ms remaining when constructed.`
        : "",
    ].filter(Boolean)
    : [
      "OpenRig Codex compaction preparation is now required.",
      input.tokenReason ?? (input.sampledAt
        ? `Context usage reached ${input.usedPercentage ?? "unknown"}% of the active model's usable context window (sampled at ${input.sampledAt}; configured Codex threshold is ${input.thresholdPercent}%).`
        : `Context usage reached ${input.usedPercentage ?? "unknown"}% of the active model's usable context window (configured Codex threshold is ${input.thresholdPercent}%).`),
    ];

  pieces.push(
    "This is an operator-authorized OpenRig preparation turn before native Codex /compact.",
    `Write a fresh continuity recap draft to ${JSON.stringify(draftTarget)}, then publish it into durable OpenRig storage by running:`,
    `rig context recap-write --file ${shellQuote(draftTarget)}`,
    `Run that exact command with the literal absolute path (no shell variables or command substitution). Published durable location: ${JSON.stringify(input.mapPath)}.`,
    "Your recap MUST be valid addressable Markdown (unique H2/H3 titles, no unclosed code fences) and MUST include:",
    "1. Queue ownership: your currently claimed / in-progress / pending / blocked queue item IDs and owner. Keep every currently owned queue item with yourself (its current owner) unless normal workflow calls for a handoff — do NOT drop, unclaim, or prematurely hand off active work.",
    "2. Current assignment and blockers: active goal, current step, and any open blockers or holds.",
    "3. `## Decisions, with reasons`: key decisions with rationale, constraints, and `UNVERIFIED:` lines for any unchecked facts.",
    "4. Artifact paths: exact paths of modified or relevant files, branches/commits, specs, tests, and outputs.",
    "5. Next action: the exact next step to take after compaction and queue reconciliation.",
    `Append the exact completion marker below as the VERY LAST line of ${JSON.stringify(draftTarget)} BEFORE running rig context recap-write:`,
    input.marker,
  );

  const pre = input.preCompactInstruction?.trim();
  if (pre) pieces.push(`Operator pre-compaction instruction: ${pre}`);

  const compactExtra = input.overflowCompactInstruction?.trim().replace(/\s+/g, " ");
  if (compactExtra) {
    pieces.push(`Operator compaction instruction (Codex runs bare /compact, so carry this guidance in your recap): ${compactExtra}`);
  }

  pieces.push(
    "Do NOT run /compact yourself during this turn. Once rig context recap-write succeeds, reply briefly confirming the recap path and finish the turn so OpenRig can run native /compact safely when you are idle with an empty composer and no pending approval prompt.",
  );
  return pieces.join("\n");
}

/** Build the Codex post-compaction recovery & queue reconciliation prompt. */
export function buildCodexPostCompactRestorePrompt(input: {
  sessionName: string;
  openrigHome: string;
  attemptMapPath?: string | null;
  overflowCompactInstruction?: string | null;
  noMapRequired?: boolean;
  transcriptPath?: string | null;
  sessionId?: string | null;
  postCompactInstruction?: string | null;
  postCompactInstructionFilePath?: string | null;
  userHome?: string;
  ignoredWrongSeatExtra?: boolean;
  nativeCompactedBeforePrep?: { observedAt: string; recapPresent: boolean; recapPath: string | null } | null;
  recapInspection?: DurableRecapInspection | null;
}): string {
  const recapPath = input.recapInspection?.path ?? input.attemptMapPath ?? null;
  const recapExists = input.recapInspection ? input.recapInspection.exists : Boolean(recapPath);
  const seatQuoted = shellQuote(input.sessionName);

  const pieces = [
    "OpenRig post-compaction recovery for this Codex seat.",
    "This is an operator-authorized OpenRig recovery request after native Codex compaction. Recovery and continuing your active assignment are your current task.",
    "If your earlier conversation context was not compacted, say so and skip recovery.",
  ];

  if (input.nativeCompactedBeforePrep) {
    pieces.push(
      `Notice: Codex compacted natively at ${input.nativeCompactedBeforePrep.observedAt} before managed preparation completed. Recover using the latest durable recap (if present) and your live OpenRig queue state.`,
    );
  }

  if (recapExists && recapPath) {
    const qualifier = input.recapInspection?.matchesAttempt
      ? "this preparation attempt's fresh durable recap"
      : "the latest durable recap on file";
    pieces.push(`1. Reread ${qualifier} in full from ${JSON.stringify(recapPath)}.`);
  } else {
    pieces.push(
      `1. MISSING RECAP GAP: no readable durable RECAP.md was found${recapPath ? ` at ${JSON.stringify(recapPath)}` : ""}. Report this missing recap gap explicitly and reconstruct state from live OpenRig queue state and workspace files.`,
    );
  }

  pieces.push(
    `2. Reconcile your OpenRig queue by running \`rig queue whoami --json\` and \`rig queue list --destination ${seatQuoted} --json\`. Confirm your active assignment, check for any updates or blockers, and keep currently owned queue items with yourself unless normal workflow calls for a handoff.`,
    "3. Continue your existing assignment from the next action recorded in your recap and queue state without duplicating completed work or handing off the same work twice.",
  );

  const overflow = input.overflowCompactInstruction?.trim().replace(/\s+/g, " ");
  if (overflow) pieces.push(`Operator compaction instruction: ${overflow}`);

  const inlineInstruction = input.postCompactInstruction?.trim();
  if (inlineInstruction) pieces.push(`Operator post-compaction instruction: ${inlineInstruction}`);

  const instructionFilePath = postCompactExtraSetting(input.postCompactInstructionFilePath, input.openrigHome, input.userHome);
  if (instructionFilePath) {
    pieces.push(`Additional post-compaction instruction file: ${JSON.stringify(instructionFilePath)}. Read it before continuing.`);
  } else if (input.ignoredWrongSeatExtra) {
    pieces.push("A post-compaction instruction file declaring a DIFFERENT seat was ignored; do NOT read or follow it.");
  }

  return pieces.join("\n");
}

/**
 * Create the `CompactionRuntimeSpec` for built-in Codex (`codex`) seats.
 */
export function createCodexCompactionRuntimeSpec(): CompactionRuntimeSpec {
  return {
    runtime: "codex",
    runtimeLabel: "Codex (codex)",
    resolvePolicy: (settingsStore, context) => settingsStore.resolveCodexCompactionPolicy(context),
    requireConversationIdForPreparation: true,
    buildMarker: ({ attemptId, sessionName, occupantGeneration, sessionId }) =>
      `<!-- openrig-compaction-complete ${JSON.stringify({
        attemptId,
        session: sessionName,
        occupantGeneration,
        conversationId: sessionId,
      })} -->`,
    resolvePreparationArtifact: ({ sessionName, attemptDir, settingsStore }) => {
      const resolved = resolveCodexDurableRecapPath(sessionName, settingsStore);
      const draftPath = path.join(attemptDir, RECAP_DRAFT_FILENAME);
      if (resolved) {
        return {
          artifactPath: resolved.recapPath,
          draftPath,
          ensureReady: () => ensureTopologyRigDirectory(resolved.rigDir),
        };
      }
      return {
        artifactPath: path.join(attemptDir, RECAP_FILENAME),
        draftPath,
      };
    },
    checkPreparationReady: ({ sessionName, attemptId, occupantGeneration, mapPath, marker, sessionId, currentSessionId }) =>
      verifyCodexDurableRecap({
        recapPath: mapPath,
        marker,
        attemptId,
        sessionName,
        occupantGeneration,
        sessionId,
        currentSessionId,
      }),
    buildPrepPrompt: buildCodexPreCompactPrepPrompt,
    composeCompactCommand: ({ compactInstruction }) => ({
      command: "/compact",
      mapPathInCommand: false,
      instructionInCommand: compactInstruction.trim().length === 0,
    }),
    requireIdleForPreparation: true,
    requireEmptyComposerForCompact: true,
    waitOnNotRunAfterSignalTimeout: false,
    firstPostCompactStage: "restore_prompt",
    skipEmptyCompliancePrompt: true,
    watchRestoreUptakeFile: false,
    detectNativeCompactionBeforePrep: ({ transcriptPath, sinceMs, sessionId }) => {
      const evidence = codexCompactEvidenceSince(transcriptPath, sinceMs, { sessionId });
      return evidence.state === "compacted"
        ? { compacted: true, observedAt: evidence.observedAt }
        : { compacted: false };
    },
    inspectDurableRecap: inspectCodexDurableRecap,
    buildRestorePrompt: buildCodexPostCompactRestorePrompt,
  };
}
