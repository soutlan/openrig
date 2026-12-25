import type Database from "better-sqlite3";
import { shellQuote } from "../adapters/shell-quote.js";
import type { EarlyNativeCompactionInfo, MissingRecapInfo } from "./compaction-runtime-spec.js";
import type { UnconfirmedCompaction } from "./claude-compaction-enforcer.js";
import { recoveryRecipient, type RecoveryInability } from "./compaction-restore-notice.js";
import type { QueueRepository } from "./queue-repository.js";

const NO_CAPABLE_RECIPIENT = "; no capable recovery recipient";

/**
 * Surface that Codex compacted natively before managed preparation finished,
 * naming whether a durable RECAP.md was available for recovery.
 * Never mutates the seat's own active assignment row; routes only to the recovery recipient.
 */
export async function reportCodexEarlyNativeCompaction(
  db: Database.Database,
  queue: QueueRepository,
  sessionName: string,
  info: EarlyNativeCompactionInfo,
  unable?: RecoveryInability,
): Promise<void> {
  const qitemId = `qitem-compaction-early-native-${info.attemptId}`;
  if (queue.getById(qitemId)) return;
  const recipient = recoveryRecipient(db, queue, sessionName, unable);
  const seat = shellQuote(sessionName);
  const recapSummary = info.recapPresent ? "latest durable recap available" : "NO durable RECAP.md found";
  const summary = `Codex compacted natively before prep completed for ${sessionName} (${recapSummary})`;
  const recapDetail = info.recapPresent
    ? (recipient.kind === "human"
      ? "The latest durable RECAP.md is present on the OpenRig host."
      : `Latest durable recap: ${info.recapPath}.`)
    : (recipient.kind === "human"
      ? "No readable durable RECAP.md was found on the OpenRig host; recovery is relying on live queue state and workspace artifacts."
      : `No readable durable RECAP.md was found${info.recapPath ? ` at ${info.recapPath}` : ""}; recovery is relying on live queue state and workspace artifacts.`);
  await queue.create({
    qitemId,
    sourceSession: sessionName,
    destinationSession: recipient.session,
    summary: recipient.unresolved ? `${summary}${NO_CAPABLE_RECIPIENT}` : summary,
    wakeTrigger: "openrig",
    tags: ["compaction", "codex-early-native", `attempt:${info.attemptId}`],
    evidenceRef: recipient.kind === "agent" && info.recapPresent ? info.recapPath : null,
    body: `${summary}. ${recipient.note} Codex compacted natively at ${info.observedAt} before preparation attempt ${info.attemptId} completed. OpenRig disarmed /compact so it will not compact again and dispatched post-compaction recovery with queue reconciliation. ${recapDetail} Inspect rig compact ${seat} --state --json and rig seat status ${seat} to verify the seat resumed its assignment cleanly.`,
  });
}

/**
 * Surface a missing or unreadable durable RECAP.md at post-compaction recovery time so the operator can act.
 */
export async function reportCodexMissingRecap(
  db: Database.Database,
  queue: QueueRepository,
  sessionName: string,
  info: MissingRecapInfo,
  unable?: RecoveryInability,
): Promise<void> {
  const qitemId = `qitem-compaction-missing-recap-${info.attemptId}`;
  if (queue.getById(qitemId)) return;
  const recipient = recoveryRecipient(db, queue, sessionName, unable);
  const seat = shellQuote(sessionName);
  const summary = `Missing durable RECAP.md during Codex post-compaction recovery for ${sessionName}`;
  const pathNote = recipient.kind === "human"
    ? "The seat's durable RECAP.md was absent or unreadable on the OpenRig host."
    : `Expected durable recap path: ${info.recapPath ?? "(unresolvable)"} (${info.detail}).`;
  await queue.create({
    qitemId,
    sourceSession: sessionName,
    destinationSession: recipient.session,
    summary: recipient.unresolved ? `${summary}${NO_CAPABLE_RECIPIENT}` : summary,
    wakeTrigger: "openrig",
    tags: ["compaction", "missing-recap", `attempt:${info.attemptId}`],
    evidenceRef: null,
    body: `${summary}. ${recipient.note} Detected at ${info.detectedAt} for attempt ${info.attemptId}. ${pathNote} OpenRig sent the recovery request flagging the missing recap gap and instructing the seat to reconcile its queue, but operator review is advised. Inspect rig compact ${seat} --state --json and rig capture ${seat}.`,
  });
}

/**
 * Surface an unconfirmed Codex `/compact` (no native compaction evidence within the signal wait window).
 */
export async function reportCodexUnconfirmedCompaction(
  db: Database.Database,
  queue: QueueRepository,
  sessionName: string,
  info: UnconfirmedCompaction,
  unable?: RecoveryInability,
): Promise<void> {
  const qitemId = `qitem-compaction-unconfirmed-${info.attemptId}`;
  if (queue.getById(qitemId)) return;
  const recipient = recoveryRecipient(db, queue, sessionName, unable);
  const seat = shellQuote(sessionName);
  const summary = `Unconfirmed Codex compaction for ${sessionName}: no native compaction record after /compact`;
  await queue.create({
    qitemId,
    sourceSession: sessionName,
    destinationSession: recipient.session,
    summary: recipient.unresolved ? `${summary}${NO_CAPABLE_RECIPIENT}` : summary,
    wakeTrigger: "openrig",
    tags: ["compaction", "unconfirmed-compaction", `attempt:${info.attemptId}`],
    evidenceRef: recipient.kind === "agent" ? (info.mapPath ?? null) : null,
    body: `${summary}. ${recipient.note} ${info.detail} ${info.recovery} Inspect rig compact ${seat} --state --json and rig capture ${seat} before retrying.`,
  });
}
