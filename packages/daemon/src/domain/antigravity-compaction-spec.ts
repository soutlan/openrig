import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MANAGED_COMPACT_TRUST_NOTE } from "./claude-compaction-enforcer.js";
import {
  antigravityCompactEvidenceSince,
  resolveAntigravityTranscriptPath,
} from "./antigravity-compact-evidence.js";
import type { CompactionPolicySnapshot, CompactionRuntimeSpec, DurableRecapInspection } from "./compaction-runtime-spec.js";
import { postCompactExtraSetting } from "./managed-restore-read-access.js";

/**
 * Prefix matched by `compaction-restore-bridge.cjs --runtime antigravity` and
 * `refocus.cjs --runtime antigravity` to release a `managedRefocusPending` hold
 * strictly on OpenRig's actionable restore turn (never on `/compact` or peer messages).
 */
export const ANTIGRAVITY_RESTORE_PROMPT_PREFIX =
  "Please respond to this normal user message now by restoring this Antigravity session after compaction.";

function sanitizeSessionKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.@-]/g, "_");
}

function declaredSeatOf(content: string): string | null {
  const fm = /^\s*---\s*\n([\s\S]*?)\n---/.exec(content);
  if (!fm) return null;
  const match = /^[ \t]*(?:target[_-]?seat|seat|session(?:[_-]?name)?)[ \t]*:[ \t]*["']?([^"'\n#]+?)["']?[ \t]*$/im.exec(fm[1]!);
  return match ? match[1]!.trim() : null;
}

function readSeatSafeExtraText(
  sessionName: string,
  openrigHome: string,
  globalPath: string | null | undefined,
  userHome?: string,
): { filePath: string; text: string } | null {
  const seatKey = sanitizeSessionKey(sessionName);
  const perSeatPath = path.join(openrigHome, "compaction", "post-compact-extra", `${seatKey}.md`);
  const candidates = [perSeatPath, postCompactExtraSetting(globalPath, openrigHome, userHome)].filter(
    (candidate): candidate is string => Boolean(candidate),
  );
  for (const candidate of candidates) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    let content: string;
    try {
      content = fs.readFileSync(candidate, "utf8");
    } catch {
      continue;
    }
    const declared = declaredSeatOf(content);
    if (declared && sanitizeSessionKey(declared) !== seatKey) continue;
    const trimmed = content.trim();
    if (trimmed) return { filePath: candidate, text: trimmed };
  }
  return null;
}

/** Canonical per-seat pending restore marker path (`$OPENRIG_HOME/compaction/restore-pending/<seat>.json`). */
export function antigravityRestorePendingMarkerPath(openrigHome: string, sessionName: string): string {
  return path.join(openrigHome, "compaction", "restore-pending", `${sanitizeSessionKey(sessionName)}.json`);
}

export interface AntigravityRestorePendingMarker {
  version: 1;
  runtime: "antigravity";
  managedRefocusPending: true;
  createdAt: string;
  sessionName: string;
  sessionId: string | null;
  transcriptPath: string | null;
  attemptId: string;
  restoreMapPath: string | null;
  restoreInstruction: string;
  postCompactInstruction: string;
  expectedAck: string;
  deliveredAt: null;
  deliveryCount: 0;
}

/**
 * Daemon-side writer for `$OPENRIG_HOME/compaction/restore-pending/<seat>.json` (ADR 0003).
 *
 * Replaces Claude's `PreCompact` hook (which `agy 1.6.4` lacks): executed right after atomic
 * publication of `<map>` and immediately before OpenRig dispatches bare `/compact`, so
 * `compaction-restore-bridge.cjs --runtime antigravity` and `refocus.cjs --runtime antigravity`
 * fire cleanly on post-compact `PreInvocation(invocationNum === 0)` while respecting
 * `managedRefocusPending`.
 */
export function writeAntigravityRestorePendingMarker(input: {
  sessionName: string;
  attemptId: string;
  mapPath: string;
  sessionId?: string | null;
  transcriptPath?: string | null;
  openrigHome: string;
  policy: CompactionPolicySnapshot;
  now?: () => number;
  userHome?: string;
}): AntigravityRestorePendingMarker {
  const markerPath = antigravityRestorePendingMarkerPath(input.openrigHome, input.sessionName);
  const markerDir = path.dirname(markerPath);
  fs.mkdirSync(markerDir, { recursive: true });

  // Verify the destination directory and existing marker path are not symlinks.
  const dirStat = fs.lstatSync(markerDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Antigravity restore-pending directory is not a real directory");
  }
  try {
    const existingStat = fs.lstatSync(markerPath);
    if (existingStat.isSymbolicLink()) {
      throw new Error("Antigravity restore-pending marker path is a symlink");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  let mapExists = false;
  if (input.mapPath) {
    try {
      const mapStat = fs.lstatSync(input.mapPath);
      mapExists = !mapStat.isSymbolicLink() && mapStat.isFile();
    } catch {
      mapExists = false;
    }
  }

  const restoreMapPath = mapExists ? input.mapPath : null;
  const postParts: string[] = [];
  const compactExtra = input.policy.compactInstruction?.trim().replace(/\s+/g, " ");
  if (compactExtra) {
    postParts.push(`Operator compaction instruction:\n${compactExtra}`);
  }
  const inline = input.policy.messageInline?.trim();
  if (inline) {
    postParts.push(`Inline restore instruction:\n${inline}`);
  }
  const extra = readSeatSafeExtraText(
    input.sessionName,
    input.openrigHome,
    input.policy.messageFilePath,
    input.userHome ?? os.homedir(),
  );
  if (extra) {
    postParts.push(`Additional restore instruction file (${extra.filePath}):\n${extra.text}`);
  }

  const restoreInstruction = restoreMapPath
    ? `Read your per-seat restore map at ${restoreMapPath} in full with read_file, consume the delivered refocus trace and project/workflow context, and reply confirming what you read and where you resumed.`
    : "No restore map was required for this compaction; inspect your transcript_full.jsonl if needed, consume the delivered refocus trace and project/workflow context, and reply confirming where you resumed.";

  const createdAt = new Date(input.now ? input.now() : Date.now()).toISOString();
  const marker: AntigravityRestorePendingMarker = {
    version: 1,
    runtime: "antigravity",
    managedRefocusPending: true,
    createdAt,
    sessionName: input.sessionName,
    sessionId: input.sessionId?.trim() || null,
    transcriptPath: input.transcriptPath?.trim() || null,
    attemptId: input.attemptId,
    restoreMapPath,
    restoreInstruction,
    postCompactInstruction: postParts.join("\n\n"),
    expectedAck: "restored from map at <path>; resumed at step <X>",
    deliveredAt: null,
    deliveryCount: 0,
  };

  // Clear any stale Claude `.expected.json` sentinel for this seat so the bridge never treats
  // a daemon-written Antigravity marker as belonging to a detached Claude packet job.
  const sentinelPath = path.join(markerDir, `${sanitizeSessionKey(input.sessionName)}.expected.json`);
  try {
    const sentinelStat = fs.lstatSync(sentinelPath);
    if (!sentinelStat.isSymbolicLink() && sentinelStat.isFile()) {
      fs.unlinkSync(sentinelPath);
    }
  } catch {
    // absent or already removed
  }

  const tmpPath = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(marker, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, markerPath);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw error;
  }

  return marker;
}

/**
 * Best-effort symlink-safe cleanup of `$OPENRIG_HOME/compaction/restore-pending/<seat>.json`
 * when a managed Antigravity compaction attempt was not sent, cancelled, or ended without a
 * confirmed `CHECKPOINT` boundary. Only removes an `antigravity` marker matching `attemptId`
 * (when provided), so a stale cleanup never deletes a newer attempt's marker.
 */
export function clearAntigravityRestorePendingMarker(input: {
  sessionName: string;
  attemptId?: string | null;
  openrigHome: string;
}): boolean {
  const markerPath = antigravityRestorePendingMarkerPath(input.openrigHome, input.sessionName);
  const markerDir = path.dirname(markerPath);
  try {
    const dirStat = fs.lstatSync(markerDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    const fileStat = fs.lstatSync(markerPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as {
      runtime?: unknown;
      sessionName?: unknown;
      attemptId?: unknown;
    };
    if (!parsed || typeof parsed !== "object") return false;
    if (parsed.runtime !== "antigravity") return false;
    if (typeof parsed.sessionName === "string" && parsed.sessionName.trim() !== input.sessionName) return false;
    if (input.attemptId && parsed.attemptId !== input.attemptId) return false;
    fs.unlinkSync(markerPath);
    return true;
  } catch {
    return false;
  }
}

function readRegularUtf8File(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function endsWithCompletionMarker(content: string, marker: string): boolean {
  const trimmed = content.trimEnd();
  if (!trimmed || !marker) return false;
  const lastNewline = trimmed.lastIndexOf("\n");
  const lastLine = (lastNewline >= 0 ? trimmed.slice(lastNewline + 1) : trimmed).trim();
  return lastLine === marker.trim();
}

/**
 * Inspect an Antigravity attempt's durable restore map (and atomically publish a completed
 * `<mapPath>.tmp` draft when native compaction struck before OpenRig polled the finished map).
 */
export function inspectAntigravityRestoreMap(input: {
  mapPath: string;
  marker: string;
}): DurableRecapInspection {
  const mapPath = input.mapPath?.trim() || null;
  if (!mapPath) {
    return { path: null, exists: false, matchesAttempt: false, detail: "no restore map path configured" };
  }
  const existing = readRegularUtf8File(mapPath);
  const existingNonEmpty = Boolean(existing && existing.trim().length > 0);
  if (existingNonEmpty && endsWithCompletionMarker(existing!, input.marker)) {
    return {
      path: mapPath,
      exists: true,
      matchesAttempt: true,
    };
  }
  const draftPath = `${mapPath}.tmp`;
  const draft = readRegularUtf8File(draftPath);
  if (draft && draft.trim().length > 0 && endsWithCompletionMarker(draft, input.marker)) {
    try {
      const parentStat = fs.lstatSync(path.dirname(mapPath));
      let destSafe = true;
      try {
        const destStat = fs.lstatSync(mapPath);
        if (destStat.isSymbolicLink() || !destStat.isFile()) destSafe = false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") destSafe = false;
      }
      if (!parentStat.isSymbolicLink() && parentStat.isDirectory() && destSafe) {
        fs.renameSync(draftPath, mapPath);
        return { path: mapPath, exists: true, matchesAttempt: true };
      }
    } catch {
      // Fall back to reporting the completed draft path if atomic rename fails.
    }
    return { path: draftPath, exists: true, matchesAttempt: true };
  }
  if (existingNonEmpty) {
    return {
      path: mapPath,
      exists: true,
      matchesAttempt: false,
    };
  }
  return {
    path: mapPath,
    exists: false,
    matchesAttempt: false,
    detail: "restore map not published yet",
  };
}

/** Build the Antigravity pre-compaction preparation prompt delivered on the normal user channel. */
export function buildAntigravityPreCompactPrepPrompt(input: {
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
  const pieces = input.mode === "manual"
    ? [
      "OpenRig manual compaction was requested for this Antigravity seat. This request does not depend on the context threshold.",
      input.deadlineAt !== null
        ? `Preparation deadline: ${new Date(input.deadlineAt).toISOString()} (UTC); ${Math.max(0, input.deadlineAt - input.constructedAt)} ms remaining when this request was constructed, not guaranteed remaining on receipt. Delivery time, writing the complete restore map, and becoming idle share this deadline.`
        : "",
    ].filter(Boolean)
    : [
      "OpenRig Antigravity automatic compaction preparation is now required.",
      input.tokenReason ?? (input.sampledAt
        ? `Antigravity compaction-ceiling usage reached ${input.usedPercentage ?? "unknown"}% in the latest sample, taken at ${input.sampledAt}; configured Antigravity compaction threshold is ${input.thresholdPercent}%.`
        : `Antigravity compaction-ceiling usage reached ${input.usedPercentage ?? "unknown"}%; configured Antigravity compaction threshold is ${input.thresholdPercent}%.`),
    ];

  pieces.push(
    "This is an operator-authorized normal user-channel preparation request before OpenRig sends bare /compact.",
    "This preparation turn does not guarantee /compact: an incomplete map, deadline, cancellation, or later target check can stop the attempt. The completed map remains useful if that happens.",
  );

  const instruction = input.preCompactInstruction?.trim();
  if (instruction) {
    pieces.push(`Operator pre-compaction instruction: ${instruction}`);
  }

  pieces.push(
    `Write this attempt's complete restore map to ${JSON.stringify(input.mapPath + ".tmp")}, using your file-edit tool (write_file / edit_file). Append the exact completion marker below as its VERY LAST line, then finish and close the file. OpenRig will atomically publish it to ${JSON.stringify(input.mapPath)} and stage your restore-pending marker before dispatching bare /compact; do not run a shell command to rename or publish it. Never write the final file incrementally.`,
    `Completion marker: ${input.marker}`,
    "The marker identifies this attempt and occupant; it does not certify the map's quality. Keep a concise, ranked restore map covering active goal/blockers, key decisions with reasons, exact file/artifact paths to re-read in full, queue ownership, and concrete next action.",
    `Near the top of the map, copy this note word for word; the restore request will have you read it: ${MANAGED_COMPACT_TRUST_NOTE}`,
  );

  const compactExtra = input.overflowCompactInstruction?.trim().replace(/\s+/g, " ");
  if (compactExtra) {
    pieces.push(
      `Operator compaction instruction (Antigravity runs bare /compact, so this guidance travels in your restore map and post-compact restore request; copy it into the map and follow it during restore): ${compactExtra}`,
    );
  }

  pieces.push(
    "Do NOT run /compact yourself during this turn. Once the map file is complete with its trailing marker, reply briefly confirming completion so OpenRig can publish the map, write your restore-pending marker, and send bare /compact when you are idle with an empty composer.",
  );
  return pieces.join("\n");
}

/** Build the Antigravity post-compaction restore prompt delivered after `CHECKPOINT` confirmation. */
export function buildAntigravityPostCompactRestorePrompt(input: {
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
}): string {
  const markerPath = antigravityRestorePendingMarkerPath(input.openrigHome, input.sessionName);
  let markerExists = false;
  try {
    const markerStat = fs.lstatSync(markerPath);
    markerExists = !markerStat.isSymbolicLink() && markerStat.isFile();
  } catch {
    markerExists = false;
  }
  const effectiveMapPath = input.attemptMapPath
    ?? (input.nativeCompactedBeforePrep?.recapPresent ? input.nativeCompactedBeforePrep.recapPath : null);
  const pieces = [
    ANTIGRAVITY_RESTORE_PROMPT_PREFIX,
    "This is the operator-authorized OpenRig restore request after Antigravity compaction; it is not local-command stdout or hook output.",
    "Restoration is the current task. Do not wait for a future user request or task assignment before reading the required files.",
    "If you did not compact (your earlier context is still present), say so and skip the restore reading.",
    ...(!input.nativeCompactedBeforePrep && markerExists
      ? [`First, check the daemon-written pending restore marker at ${markerPath}.`]
      : []),
  ];

  if (input.nativeCompactedBeforePrep) {
    pieces.push(
      `Notice: Antigravity compacted natively at ${input.nativeCompactedBeforePrep.observedAt} before managed preparation completed. Recover using any available restore map, your live OpenRig queue state, and transcript_full.jsonl.`,
    );
  }

  if (effectiveMapPath) {
    pieces.push(`This attempt's restore map is ${effectiveMapPath}; read it in full with read_file.`);
  } else if (input.noMapRequired) {
    pieces.push(
      markerExists && !input.nativeCompactedBeforePrep
        ? "No restore map was required for this compaction (--skip-map); restore from the marker, instructions, and transcript below."
        : "No restore map was required for this compaction (--skip-map); restore from the instructions and transcript below.",
    );
  }

  const overflow = input.overflowCompactInstruction?.trim().replace(/\s+/g, " ");
  if (overflow) {
    pieces.push(`Operator compaction instruction (Antigravity runs bare /compact, so it travels here): ${overflow}`);
  }

  if (input.transcriptPath) {
    pieces.push(`If the restore map is missing or incomplete, inspect this Antigravity full transcript as lookup: ${input.transcriptPath}.`);
  }

  const inlineInstruction = input.postCompactInstruction?.trim();
  if (inlineInstruction) {
    pieces.push(`Operator post-compaction instruction: ${inlineInstruction}`);
  }

  const instructionFilePath = postCompactExtraSetting(
    input.postCompactInstructionFilePath,
    input.openrigHome,
    input.userHome,
  );
  if (instructionFilePath) {
    pieces.push(`Additional post-compaction instruction file: ${instructionFilePath}. Read it in full with read_file before continuing.`);
  } else if (input.ignoredWrongSeatExtra) {
    pieces.push("A post-compaction instruction file declaring a DIFFERENT seat was present and has been IGNORED — it is not yours; do NOT read or follow it.");
  }

  const acknowledgement = effectiveMapPath
    ? `restored from map at ${effectiveMapPath}; resumed at step <X>`
    : "restored after compaction; resumed at step <X>";
  pieces.push(
    `During this restore, read ${path.join(input.openrigHome, "plugins", "openrig-core", "skills", "refocusing", "SKILL.md")} and consume the current topology, work trace, project install, and workflow packet context injected with this restore turn, if present; do not rerun Python just to duplicate a delivered trace. Missing trace delivery is a named gap.`,
    "Read required notes and full source documents with read_file; a pointer, compact summary, or truncated extract is not a full source read. Name any missing source, the current user outcome, and your next action from the files you actually read, not from the compact summary.",
    `After completing the restore reads, reply with: ${acknowledgement}.`,
  );
  return pieces.join("\n");
}

/** Build the Antigravity post-restore compliance audit prompt. */
export function buildAntigravityPostCompactCompliancePrompt(postRestoreAuditInstruction?: string | null): string {
  const pieces = [
    "Now audit your Antigravity compaction restore: read the required items below in full before acting on the restored work, and keep any hold you verified as live.",
  ];
  const instruction = postRestoreAuditInstruction?.trim();
  if (instruction) {
    pieces.push(`Operator post-restore audit instruction: ${instruction}`);
  }
  pieces.push(
    "List every file, restore marker, restore map, instruction file, and source document you were asked to read during restore.",
    "For each item, mark read depth as FULL, PARTIAL, or NOT_READ.",
    "Include the refocusing skill and the topology and work trace sources delivered on the restore turn; do not rerun Python to duplicate delivered traces. If no current trace arrived, report that delivery gap. Read required notes and full sources with read_file; pointers, compact summaries, and truncated extracts do not count as full source reads.",
    "Read every required item that is not FULL in full now, without skimming. Report the final read-depth table and reconnect note as you resume; do not hold unaffected work for them.",
  );
  return pieces.join("\n");
}

/**
 * Create the `CompactionRuntimeSpec` for built-in Antigravity (`antigravity`) seats (ADR 0003).
 */
export function createAntigravityCompactionRuntimeSpec(opts?: {
  homeDir?: string;
  now?: () => number;
}): CompactionRuntimeSpec {
  return {
    runtime: "antigravity",
    runtimeLabel: "Antigravity (antigravity)",
    resolvePolicy: (settingsStore, context) => settingsStore.resolveAntigravityCompactionPolicy(context),
    resolveTranscriptPath: (sessionId) => resolveAntigravityTranscriptPath(sessionId, opts?.homeDir),
    buildPrepPrompt: buildAntigravityPreCompactPrepPrompt,
    // ADR 0003: NEVER append MANAGED_COMPACT_PREFIX or trailing arguments to `/compact` on agy,
    // because `agy 1.6.4` executes `/compact <text>` immediately as a continuation turn.
    // Any non-empty `compact_instruction` travels via the prep map and post-compact restore prompt.
    composeCompactCommand: ({ compactInstruction }) => ({
      command: "/compact",
      mapPathInCommand: false,
      instructionInCommand: compactInstruction.trim().length === 0,
    }),
    onBeforeCompactWrite: (writeInput) => {
      writeAntigravityRestorePendingMarker({
        ...writeInput,
        now: opts?.now,
        userHome: opts?.homeDir,
      });
    },
    clearPendingRestoreMarker: (clearInput) => {
      clearAntigravityRestorePendingMarker(clearInput);
    },
    inspectDurableRecap: ({ mapPath, marker }) => inspectAntigravityRestoreMap({ mapPath, marker }),
    requireIdleForPreparation: true,
    requireEmptyComposerForCompact: true,
    waitOnNotRunAfterSignalTimeout: false,
    firstPostCompactStage: "restore_prompt",
    skipEmptyCompliancePrompt: false,
    watchRestoreUptakeFile: false,
    detectNativeCompactionBeforePrep: ({ transcriptPath, sinceMs, sessionId }) => {
      const evidence = antigravityCompactEvidenceSince(transcriptPath, sinceMs, {
        sessionId,
        homeDir: opts?.homeDir,
        allowNativeAutoCheckpoint: true,
      });
      return evidence.state === "compacted"
        ? { compacted: true, observedAt: evidence.observedAt }
        : { compacted: false };
    },
    buildRestorePrompt: buildAntigravityPostCompactRestorePrompt,
    buildCompliancePrompt: buildAntigravityPostCompactCompliancePrompt,
  };
}
