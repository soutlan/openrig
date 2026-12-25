import * as path from "node:path";

/**
 * Independent Codex pre-compaction preparation policy settings (`policies.codex_compaction.*`).
 *
 * Kept in its own module so daemon settings-store, settings-browser, CLI config-store,
 * and TUI config-model stay thin-dispatch and cleanly separated from Claude and Antigravity
 * compaction policies.
 *
 * Defaults:
 * - `enabled`: false (opt-in default-off, matching OpenRig compaction safety invariants)
 * - `threshold_percent`: 85 (85% of the active Codex model's usable context window)
 * - `live_conversation_max_delay_minutes`: 0 (off)
 */
export interface CodexCompactionPolicy {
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

export const DEFAULT_CODEX_COMPACTION_THRESHOLD_PERCENT = 85;

export const DEFAULT_CODEX_COMPACTION_PRE_COMPACT_INSTRUCTION =
  "Capture a concise, durable continuity recap for this Codex seat before native /compact: include queue ownership (keep currently claimed items with yourself unless normal workflow calls for a handoff), current assignment and blockers, decisions with rationale and constraints, exact artifact paths, and your concrete next action.";

export const DEFAULT_CODEX_COMPACTION_COMPACT_INSTRUCTION = "";

export const DEFAULT_CODEX_COMPACTION_RESTORE_INSTRUCTION =
  "Reread your seat's durable RECAP.md in full, reconcile your OpenRig queue items (`rig queue whoami --json` and `rig queue list`), preserve current queue ownership unless normal workflow calls for a handoff, and continue your existing assignment from its next action.";

export const DEFAULT_CODEX_COMPACTION_EXTRA_INSTRUCTION_FILE_PATH = "";

export const DEFAULT_CODEX_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION = "";

export const CODEX_COMPACTION_SETTINGS_KEYS = [
  "policies.codex_compaction.preparation_root",
  "policies.codex_compaction.enabled",
  "policies.codex_compaction.threshold_percent",
  "policies.codex_compaction.pre_compact_instruction",
  "policies.codex_compaction.compact_instruction",
  "policies.codex_compaction.message_inline",
  "policies.codex_compaction.message_file_path",
  "policies.codex_compaction.post_restore_audit_instruction",
  "policies.codex_compaction.live_conversation_max_delay_minutes",
] as const;

export type CodexCompactionSettingKey = (typeof CODEX_COMPACTION_SETTINGS_KEYS)[number];

export const CODEX_COMPACTION_ENV_MAP: Record<CodexCompactionSettingKey, { primary: string }> = {
  "policies.codex_compaction.preparation_root": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_PREPARATION_ROOT" },
  "policies.codex_compaction.enabled": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_ENABLED" },
  "policies.codex_compaction.threshold_percent": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_THRESHOLD_PERCENT" },
  "policies.codex_compaction.pre_compact_instruction": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_PRE_COMPACT_INSTRUCTION" },
  "policies.codex_compaction.compact_instruction": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_COMPACT_INSTRUCTION" },
  "policies.codex_compaction.message_inline": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_MESSAGE_INLINE" },
  "policies.codex_compaction.message_file_path": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_MESSAGE_FILE_PATH" },
  "policies.codex_compaction.post_restore_audit_instruction": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION" },
  "policies.codex_compaction.live_conversation_max_delay_minutes": { primary: "OPENRIG_POLICIES_CODEX_COMPACTION_LIVE_CONVERSATION_MAX_DELAY_MINUTES" },
};

export const CODEX_COMPACTION_KEY_TO_PATH: Record<CodexCompactionSettingKey, string[]> = {
  "policies.codex_compaction.preparation_root": ["policies", "codexCompaction", "preparationRoot"],
  "policies.codex_compaction.enabled": ["policies", "codexCompaction", "enabled"],
  "policies.codex_compaction.threshold_percent": ["policies", "codexCompaction", "thresholdPercent"],
  "policies.codex_compaction.pre_compact_instruction": ["policies", "codexCompaction", "preCompactInstruction"],
  "policies.codex_compaction.compact_instruction": ["policies", "codexCompaction", "compactInstruction"],
  "policies.codex_compaction.message_inline": ["policies", "codexCompaction", "messageInline"],
  "policies.codex_compaction.message_file_path": ["policies", "codexCompaction", "messageFilePath"],
  "policies.codex_compaction.post_restore_audit_instruction": ["policies", "codexCompaction", "postRestoreAuditInstruction"],
  "policies.codex_compaction.live_conversation_max_delay_minutes": ["policies", "codexCompaction", "liveConversationMaxDelayMinutes"],
};

export const CODEX_COMPACTION_DEFAULTS: CodexCompactionPolicy = {
  preparationRoot: "",
  enabled: false,
  thresholdPercent: DEFAULT_CODEX_COMPACTION_THRESHOLD_PERCENT,
  preCompactInstruction: DEFAULT_CODEX_COMPACTION_PRE_COMPACT_INSTRUCTION,
  compactInstruction: DEFAULT_CODEX_COMPACTION_COMPACT_INSTRUCTION,
  messageInline: DEFAULT_CODEX_COMPACTION_RESTORE_INSTRUCTION,
  messageFilePath: DEFAULT_CODEX_COMPACTION_EXTRA_INSTRUCTION_FILE_PATH,
  postRestoreAuditInstruction: DEFAULT_CODEX_COMPACTION_POST_RESTORE_AUDIT_INSTRUCTION,
  liveConversationMaxDelayMinutes: 0,
};

export function getCodexCompactionDefaultValue(key: CodexCompactionSettingKey): string | number | boolean {
  switch (key) {
    case "policies.codex_compaction.preparation_root": return CODEX_COMPACTION_DEFAULTS.preparationRoot;
    case "policies.codex_compaction.enabled": return CODEX_COMPACTION_DEFAULTS.enabled;
    case "policies.codex_compaction.threshold_percent": return CODEX_COMPACTION_DEFAULTS.thresholdPercent;
    case "policies.codex_compaction.pre_compact_instruction": return CODEX_COMPACTION_DEFAULTS.preCompactInstruction;
    case "policies.codex_compaction.compact_instruction": return CODEX_COMPACTION_DEFAULTS.compactInstruction;
    case "policies.codex_compaction.message_inline": return CODEX_COMPACTION_DEFAULTS.messageInline;
    case "policies.codex_compaction.message_file_path": return CODEX_COMPACTION_DEFAULTS.messageFilePath;
    case "policies.codex_compaction.post_restore_audit_instruction": return CODEX_COMPACTION_DEFAULTS.postRestoreAuditInstruction;
    case "policies.codex_compaction.live_conversation_max_delay_minutes": return CODEX_COMPACTION_DEFAULTS.liveConversationMaxDelayMinutes;
  }
}

export function isCodexCompactionSettingKey(key: string): key is CodexCompactionSettingKey {
  return (CODEX_COMPACTION_SETTINGS_KEYS as readonly string[]).includes(key);
}

export function validateCodexCompactionPreparationRoot(_raw: string, value: string | number | boolean): void {
  if (typeof value !== "string" || (value !== "" && (!path.isAbsolute(value) || value.includes("\0")))) {
    throw new Error("Invalid policies.codex_compaction.preparation_root: use an absolute path or an empty string for the default");
  }
}

export function validateCodexCompactionThresholdPercent(raw: string, coerced: string | number | boolean): void {
  const trimmed = (raw ?? "").trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid value for policies.codex_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
    );
  }
  if (typeof coerced !== "number" || !Number.isInteger(coerced)) {
    throw new Error(
      `Invalid value for policies.codex_compaction.threshold_percent: expected an integer in [1, 100], got "${raw}"`,
    );
  }
  if (coerced < 1 || coerced > 100) {
    throw new Error(
      `Invalid value for policies.codex_compaction.threshold_percent: must be in [1, 100], got ${coerced}`,
    );
  }
}

export function validateCodexCompactionLiveConversationMaxDelayMinutes(raw: string, coerced: string | number | boolean): void {
  if (!/^\d+$/.test(raw.trim()) || typeof coerced !== "number" || !Number.isInteger(coerced) || coerced < 0 || coerced > 60) {
    throw new Error(`Invalid value for policies.codex_compaction.live_conversation_max_delay_minutes: must be an integer in [0, 60] (0 is off), got "${raw}"`);
  }
}
