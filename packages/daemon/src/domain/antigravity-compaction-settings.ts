import * as path from "node:path";

/**
 * Independent Antigravity auto-compaction policy settings (`policies.antigravity_compaction.*`).
 *
 * Kept in its own module so daemon settings-store, settings-browser, CLI config-store,
 * and TUI config-model stay thin-dispatch and strictly independent from Claude and Codex
 * compaction policies.
 *
 * Defaults (ADR 0003 / Ticket 007):
 * - `enabled`: false (opt-in default-off, matching OpenRig compaction safety invariants)
 * - `threshold_percent`: 80 (80% of Antigravity's ceiling-relative `compactionUsedPercentage`,
 *   e.g. 512k ceiling on 1M models, never full-window `usedPercentage`)
 * - `live_conversation_max_delay_minutes`: 0 (off)
 */
export interface AntigravityCompactionPolicy {
  preparationRoot: string;
  enabled: boolean;
  thresholdPercent: number;
  preCompactInstruction: string;
  compactInstruction: string;
  messageInline: string;
  messageFilePath: string;
  postRestoreAuditInstruction: string;
  liveConversationMaxDelayMinutes: number;
}

export const DEFAULT_ANTIGRAVITY_COMPACTION_THRESHOLD_PERCENT = 80;

export const DEFAULT_ANTIGRAVITY_COMPACTION_PRE_COMPACT_INSTRUCTION =
  "Write a complete, ranked restore map for this Antigravity seat before OpenRig sends bare /compact: include active assignment and blockers, decisions with rationale and constraints, exact file/artifact paths to re-read in full, queue ownership, and your concrete next action.";

export const DEFAULT_ANTIGRAVITY_COMPACTION_COMPACT_INSTRUCTION = "";

export const DEFAULT_ANTIGRAVITY_COMPACTION_RESTORE_INSTRUCTION =
  "Read your per-seat restore marker and restore map in full with read_file, consume the delivered refocus trace and project/workflow context, verify your active queue ownership, and resume from your recorded next action.";

export const DEFAULT_ANTIGRAVITY_COMPACTION_EXTRA_INSTRUCTION_FILE_PATH = "";

export const DEFAULT_ANTIGRAVITY_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION =
  "Audit every required restore-map item, instruction file, and delivered refocus trace with read_file; mark each FULL, PARTIAL, or NOT_READ, finish reading any required item not yet FULL, and report the table as you resume.";

export const ANTIGRAVITY_COMPACTION_SETTINGS_KEYS = [
  "policies.antigravity_compaction.preparation_root",
  "policies.antigravity_compaction.enabled",
  "policies.antigravity_compaction.threshold_percent",
  "policies.antigravity_compaction.pre_compact_instruction",
  "policies.antigravity_compaction.compact_instruction",
  "policies.antigravity_compaction.message_inline",
  "policies.antigravity_compaction.message_file_path",
  "policies.antigravity_compaction.post_restore_audit_instruction",
  "policies.antigravity_compaction.live_conversation_max_delay_minutes",
] as const;

export type AntigravityCompactionSettingKey = (typeof ANTIGRAVITY_COMPACTION_SETTINGS_KEYS)[number];

export const ANTIGRAVITY_COMPACTION_ENV_MAP: Record<AntigravityCompactionSettingKey, { primary: string }> = {
  "policies.antigravity_compaction.preparation_root": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_PREPARATION_ROOT" },
  "policies.antigravity_compaction.enabled": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_ENABLED" },
  "policies.antigravity_compaction.threshold_percent": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_THRESHOLD_PERCENT" },
  "policies.antigravity_compaction.pre_compact_instruction": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_PRE_COMPACT_INSTRUCTION" },
  "policies.antigravity_compaction.compact_instruction": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_COMPACT_INSTRUCTION" },
  "policies.antigravity_compaction.message_inline": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_MESSAGE_INLINE" },
  "policies.antigravity_compaction.message_file_path": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_MESSAGE_FILE_PATH" },
  "policies.antigravity_compaction.post_restore_audit_instruction": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION" },
  "policies.antigravity_compaction.live_conversation_max_delay_minutes": { primary: "OPENRIG_POLICIES_ANTIGRAVITY_COMPACTION_LIVE_CONVERSATION_MAX_DELAY_MINUTES" },
};

export const ANTIGRAVITY_COMPACTION_KEY_TO_PATH: Record<AntigravityCompactionSettingKey, string[]> = {
  "policies.antigravity_compaction.preparation_root": ["policies", "antigravityCompaction", "preparationRoot"],
  "policies.antigravity_compaction.enabled": ["policies", "antigravityCompaction", "enabled"],
  "policies.antigravity_compaction.threshold_percent": ["policies", "antigravityCompaction", "thresholdPercent"],
  "policies.antigravity_compaction.pre_compact_instruction": ["policies", "antigravityCompaction", "preCompactInstruction"],
  "policies.antigravity_compaction.compact_instruction": ["policies", "antigravityCompaction", "compactInstruction"],
  "policies.antigravity_compaction.message_inline": ["policies", "antigravityCompaction", "messageInline"],
  "policies.antigravity_compaction.message_file_path": ["policies", "antigravityCompaction", "messageFilePath"],
  "policies.antigravity_compaction.post_restore_audit_instruction": ["policies", "antigravityCompaction", "postRestoreAuditInstruction"],
  "policies.antigravity_compaction.live_conversation_max_delay_minutes": ["policies", "antigravityCompaction", "liveConversationMaxDelayMinutes"],
};

export const ANTIGRAVITY_COMPACTION_DEFAULTS: AntigravityCompactionPolicy = {
  preparationRoot: "",
  enabled: false,
  thresholdPercent: DEFAULT_ANTIGRAVITY_COMPACTION_THRESHOLD_PERCENT,
  preCompactInstruction: DEFAULT_ANTIGRAVITY_COMPACTION_PRE_COMPACT_INSTRUCTION,
  compactInstruction: DEFAULT_ANTIGRAVITY_COMPACTION_COMPACT_INSTRUCTION,
  messageInline: DEFAULT_ANTIGRAVITY_COMPACTION_RESTORE_INSTRUCTION,
  messageFilePath: DEFAULT_ANTIGRAVITY_COMPACTION_EXTRA_INSTRUCTION_FILE_PATH,
  postRestoreAuditInstruction: DEFAULT_ANTIGRAVITY_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION,
  liveConversationMaxDelayMinutes: 0,
};

export function getAntigravityCompactionDefaultValue(key: AntigravityCompactionSettingKey): string | number | boolean {
  switch (key) {
    case "policies.antigravity_compaction.preparation_root": return ANTIGRAVITY_COMPACTION_DEFAULTS.preparationRoot;
    case "policies.antigravity_compaction.enabled": return ANTIGRAVITY_COMPACTION_DEFAULTS.enabled;
    case "policies.antigravity_compaction.threshold_percent": return ANTIGRAVITY_COMPACTION_DEFAULTS.thresholdPercent;
    case "policies.antigravity_compaction.pre_compact_instruction": return ANTIGRAVITY_COMPACTION_DEFAULTS.preCompactInstruction;
    case "policies.antigravity_compaction.compact_instruction": return ANTIGRAVITY_COMPACTION_DEFAULTS.compactInstruction;
    case "policies.antigravity_compaction.message_inline": return ANTIGRAVITY_COMPACTION_DEFAULTS.messageInline;
    case "policies.antigravity_compaction.message_file_path": return ANTIGRAVITY_COMPACTION_DEFAULTS.messageFilePath;
    case "policies.antigravity_compaction.post_restore_audit_instruction": return ANTIGRAVITY_COMPACTION_DEFAULTS.postRestoreAuditInstruction;
    case "policies.antigravity_compaction.live_conversation_max_delay_minutes": return ANTIGRAVITY_COMPACTION_DEFAULTS.liveConversationMaxDelayMinutes;
  }
}

export function isAntigravityCompactionSettingKey(key: string): key is AntigravityCompactionSettingKey {
  return (ANTIGRAVITY_COMPACTION_SETTINGS_KEYS as readonly string[]).includes(key);
}

export function validateAntigravityCompactionPreparationRoot(_raw: string, value: string | number | boolean): void {
  if (typeof value !== "string" || (value !== "" && (!path.isAbsolute(value) || value.includes("\0")))) {
    throw new Error("Invalid policies.antigravity_compaction.preparation_root: use an absolute path or an empty string for the default");
  }
}

export function validateAntigravityCompactionThresholdPercent(raw: string, coerced: string | number | boolean): void {
  const trimmed = (raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid value for policies.antigravity_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
    );
  }
  if (typeof coerced !== "number" || !Number.isInteger(coerced)) {
    throw new Error(
      `Invalid value for policies.antigravity_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
    );
  }
  if (coerced < 1 || coerced > 100) {
    throw new Error(
      `Invalid value for policies.antigravity_compaction.threshold_percent: must be in [1, 100], got ${coerced}`,
    );
  }
}

export function validateAntigravityCompactionLiveConversationMaxDelayMinutes(raw: string, coerced: string | number | boolean): void {
  if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0 || coerced > 60) {
    throw new Error(`Invalid value for policies.antigravity_compaction.live_conversation_max_delay_minutes: must be an integer in [0, 60] (0 is off), got "${raw}"`);
  }
}
