// Antigravity (agy) native permission rules, MCP opt-out, per-seat JSON persistence
// (zero SQLite migrations), policy mapping, and seat-deterministic --settings compiler.

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { getOpenRigHome } from "../openrig-compat.js";
import { insideSeatStorage, seatSkillPaths, writeInsideSeatStorage } from "./seat-skill-storage.js";
import { builtinLaunchPosture } from "./permission-policy/policy-ref.js";
import type { EventBus } from "./event-bus.js";
import type { PersistedEvent, RigEvent } from "./types.js";

export const ANTIGRAVITY_PERMISSIONS_SCHEMA = "openrig.antigravity-permissions/v1" as const;

export const ANTIGRAVITY_PERMISSION_ACTIONS = [
  "command",
  "read_file",
  "write_file",
  "read_url",
  "execute_url",
  "download_url",
  "mcp",
] as const;

export type AntigravityPermissionAction = (typeof ANTIGRAVITY_PERMISSION_ACTIONS)[number];

export const ANTIGRAVITY_PERMISSION_MODES = [
  "locked",
  "floor",
  "accept-edits",
  "auto",
  "full_bypass",
  "yolo",
] as const;

export type AntigravityPermissionMode = (typeof ANTIGRAVITY_PERMISSION_MODES)[number];

export type AntigravityMcp = "none";

export interface AntigravityPermissionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface AntigravitySeatPermissionsRecord {
  schema: typeof ANTIGRAVITY_PERMISSIONS_SCHEMA;
  mode?: AntigravityPermissionMode | null;
  rules?: AntigravityPermissionRules | null;
  mcp?: AntigravityMcp | null;
  updatedAt?: string;
  actor?: string;
  reason?: string;
}

export interface AntigravitySeatKey {
  rigId: string;
  logicalId: string;
}

export interface AntigravityPolicyMappingResult {
  effectiveMode: string;
  launchPosture: "floor" | "full_bypass" | "auto";
  permissionMode?: string;
}

const RULE_LISTS = ["allow", "ask", "deny"] as const;
const ACTION_SET = new Set<string>(ANTIGRAVITY_PERMISSION_ACTIONS);
const MODE_SET = new Set<string>(ANTIGRAVITY_PERMISSION_MODES);
const RULE_ENVELOPE_RE = /^([a-z_]+)\((.+)\)$/;
const MCP_SERVER_RE = /^[A-Za-z0-9._-]+$/;
const MCP_TOOL_RE = /^(?:\*|[A-Za-z0-9._:-]+)$/;

/**
 * Validate a single native Antigravity permission rule (`action(target)`).
 * Accepted actions: command, read_file, write_file, read_url, execute_url, download_url, mcp.
 */
export function validateAntigravityPermissionRule(value: unknown, label = "antigravity_permissions"): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim() || /[\0\r\n]/.test(value)) {
    throw new Error(`${label}: expected a single-line Antigravity permission rule action(target) without leading/trailing whitespace`);
  }
  const match = RULE_ENVELOPE_RE.exec(value);
  if (!match) {
    throw new Error(
      `${label}: invalid Antigravity permission rule ${JSON.stringify(value)}; expected action(target) with action in ${ANTIGRAVITY_PERMISSION_ACTIONS.join(", ")}`,
    );
  }
  const action = match[1]!;
  const target = match[2]!;
  if (!ACTION_SET.has(action)) {
    throw new Error(
      `${label}: unsupported Antigravity permission action "${action}"; supported actions are ${ANTIGRAVITY_PERMISSION_ACTIONS.join(", ")}`,
    );
  }
  if (!target.trim()) {
    throw new Error(`${label}: ${action}(...) requires a non-empty target`);
  }

  if (action === "mcp") {
    if (target !== "*") {
      const parts = target.split("/");
      if (parts.length !== 2 || !MCP_SERVER_RE.test(parts[0]!) || !MCP_TOOL_RE.test(parts[1]!)) {
        throw new Error(
          `${label}: mcp(...) target must be "*", "<server>/*", or "<server>/<tool>" (got ${JSON.stringify(value)})`,
        );
      }
    }
  } else if (action === "command") {
    if (target.startsWith("regex:") && target.slice("regex:".length).trim().length === 0) {
      throw new Error(`${label}: command(regex:...) requires a non-empty pattern`);
    }
  } else if (action === "read_url" || action === "execute_url" || action === "download_url") {
    if (/\s/.test(target)) {
      throw new Error(`${label}: ${action}(...) target must not contain whitespace (got ${JSON.stringify(value)})`);
    }
  }

  return value;
}

/** Validate `antigravity_permissions: { allow?, ask?, deny? }` against native `agy` rule syntax. */
export function validateAntigravityPermissionRules(
  value: unknown,
  label = "antigravity_permissions",
): AntigravityPermissionRules {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label}: expected an object with allow, ask, and/or deny arrays`);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(RULE_LISTS as readonly string[]).includes(key)) {
      throw new Error(`${label}.${key}: unsupported key; only allow, ask and deny are supported`);
    }
  }
  const lists: AntigravityPermissionRules = { allow: [], ask: [], deny: [] };
  for (const key of RULE_LISTS) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key])) {
      throw new Error(`${label}.${key}: expected a list of Antigravity permission rules`);
    }
    lists[key] = (raw[key] as unknown[]).map((rule, index) =>
      validateAntigravityPermissionRule(rule, `${label}.${key}[${index}]`),
    );
  }
  return lists;
}

/** Validate `antigravity_mcp: "none"` (mirrors `claude_mcp: "none"`). */
export function validateAntigravityMcp(value: unknown, label = "antigravity_mcp"): AntigravityMcp {
  if (value !== "none") {
    throw new Error(`${label}: must be "none" (omit it for normal MCP loading)`);
  }
  return value;
}

/** Validate an explicit per-seat Antigravity permission mode. */
export function validateAntigravityPermissionMode(
  value: unknown,
  label = "mode",
): AntigravityPermissionMode {
  if (typeof value !== "string" || !MODE_SET.has(value)) {
    throw new Error(
      `${label}: Antigravity permission mode must be one of ${ANTIGRAVITY_PERMISSION_MODES.join(", ")} (or "inherit" to clear)`,
    );
  }
  return value as AntigravityPermissionMode;
}

/** Per-seat JSON storage path: `$OPENRIG_HOME/state/seats/<rig>/<logicalId>/antigravity/permissions.json`. */
export function antigravityPermissionsFilePath(
  key: AntigravitySeatKey,
  openrigHome: string = getOpenRigHome(),
): string {
  const paths = seatSkillPaths({ rigId: key.rigId, logicalId: key.logicalId, runtime: "antigravity" }, openrigHome);
  return nodePath.join(paths.root, "permissions.json");
}

function validateStoredRecord(parsed: unknown, filePath: string): AntigravitySeatPermissionsRecord {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${filePath}: expected a JSON object`);
  }
  const raw = parsed as Record<string, unknown>;
  if (raw.schema !== undefined && raw.schema !== ANTIGRAVITY_PERMISSIONS_SCHEMA) {
    throw new Error(`${filePath}: unsupported schema ${JSON.stringify(raw.schema)}`);
  }
  const mode = raw.mode === undefined || raw.mode === null
    ? null
    : validateAntigravityPermissionMode(raw.mode, `${filePath}.mode`);
  const rules = raw.rules === undefined || raw.rules === null
    ? null
    : validateAntigravityPermissionRules(raw.rules, `${filePath}.rules`);
  const mcp = raw.mcp === undefined || raw.mcp === null
    ? null
    : validateAntigravityMcp(raw.mcp, `${filePath}.mcp`);

  return {
    schema: ANTIGRAVITY_PERMISSIONS_SCHEMA,
    ...(mode !== null ? { mode } : {}),
    ...(rules !== null ? { rules } : {}),
    ...(mcp !== null ? { mcp } : {}),
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    ...(typeof raw.actor === "string" ? { actor: raw.actor } : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  };
}

/**
 * Read persisted per-seat Antigravity permissions from `permissions.json`.
 * Returns `null` when absent; throws fail-closed when corrupt or invalid.
 */
export function readAntigravitySeatPermissions(filePath: string): AntigravitySeatPermissionsRecord | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      `Cannot read Antigravity permissions at ${filePath} (${(error as Error).message}). Repair with rig seat set-permissions before launching.`,
    );
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return validateStoredRecord(parsed, filePath);
  } catch (error) {
    throw new Error(
      `Invalid Antigravity permissions at ${filePath} (${(error as Error).message}). Repair with rig seat set-permissions before launching.`,
    );
  }
}

function isCanonicalSeatsRoot(seatRoot: string): boolean {
  const anchor = nodePath.dirname(nodePath.dirname(nodePath.dirname(nodePath.resolve(seatRoot))));
  return nodePath.basename(anchor) === "seats";
}

function assertSafePermissionsFilePath(filePath: string): string {
  const seatRoot = nodePath.dirname(nodePath.resolve(filePath));
  if (isCanonicalSeatsRoot(seatRoot) && !insideSeatStorage(seatRoot, filePath)) {
    throw new Error(`${filePath} is not inside this seat's storage (a link on the way); not written`);
  }
  return seatRoot;
}

/** Atomically persist per-seat Antigravity permissions to `permissions.json`. */
export function writeAntigravitySeatPermissions(
  filePath: string,
  record: AntigravitySeatPermissionsRecord,
): void {
  const validated = validateStoredRecord(record, filePath);
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  const seatRoot = assertSafePermissionsFilePath(filePath);
  if (isCanonicalSeatsRoot(seatRoot)) {
    writeInsideSeatStorage(seatRoot, filePath, payload);
    return;
  }
  const dir = nodePath.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { encoding: "utf-8", flag: "wx" });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup errors */ }
    throw error;
  }
}

/**
 * Persist authored `antigravity_permissions` and/or `antigravity_mcp` from RigSpec
 * strictly into per-seat `permissions.json` (zero SQLite migrations).
 */
export function persistAntigravitySpecPermissions(
  key: AntigravitySeatKey,
  input: {
    rules?: AntigravityPermissionRules;
    mcp?: AntigravityMcp;
    actor?: string;
    reason?: string;
  },
  openrigHome: string = getOpenRigHome(),
): string | null {
  if (input.rules === undefined && input.mcp === undefined) return null;
  const filePath = antigravityPermissionsFilePath(key, openrigHome);
  const existing = readAntigravitySeatPermissions(filePath);
  const next: AntigravitySeatPermissionsRecord = {
    schema: ANTIGRAVITY_PERMISSIONS_SCHEMA,
    ...(existing?.mode ? { mode: existing.mode } : {}),
    ...(input.rules !== undefined
      ? { rules: validateAntigravityPermissionRules(input.rules) }
      : existing?.rules ? { rules: existing.rules } : {}),
    ...(input.mcp !== undefined
      ? { mcp: validateAntigravityMcp(input.mcp) }
      : existing?.mcp ? { mcp: existing.mcp } : {}),
    updatedAt: new Date().toISOString(),
    actor: input.actor ?? "rigspec",
    reason: input.reason ?? "RigSpec materialization",
  };
  writeAntigravitySeatPermissions(filePath, next);
  return filePath;
}

/** Look up a node's `(rigId, logicalId)` and read its per-seat Antigravity `permissions.json`. */
export function readAntigravitySeatPermissionsForNode(
  db: Pick<Database.Database, "prepare">,
  nodeId: string,
  openrigHome: string = getOpenRigHome(),
): { key: AntigravitySeatKey; filePath: string; record: AntigravitySeatPermissionsRecord | null } | null {
  let row: { rig_id: string; logical_id: string; runtime: string | null } | undefined;
  try {
    row = db.prepare("SELECT rig_id, logical_id, runtime FROM nodes WHERE id = ?").get(nodeId) as
      | { rig_id: string; logical_id: string; runtime: string | null }
      | undefined;
  } catch {
    return null;
  }
  if (!row || row.runtime !== "antigravity") return null;
  const key: AntigravitySeatKey = { rigId: row.rig_id, logicalId: row.logical_id };
  const filePath = antigravityPermissionsFilePath(key, openrigHome);
  return { key, filePath, record: readAntigravitySeatPermissions(filePath) };
}

/**
 * Map an explicit Antigravity mode selection or OpenRig `permission_policy` onto
 * Antigravity's native launch posture and `permissionMode`:
 * - `builtin:locked` / mode `"locked"` → default review (`permissionMode: "locked"`, `agentMode: ""`, `toolPermission: "request-review"`)
 * - `builtin:standard` / `builtin:open` / floor / mode `"floor"|"accept-edits"` → `--mode accept-edits`
 * - `builtin:auto` / mode `"auto"` → `--mode auto --sandbox`
 * - `builtin:yolo` / `full_bypass` / mode `"full_bypass"|"yolo"` → `--dangerously-skip-permissions`
 */
export function mapAntigravityPermissionPolicy(input: {
  explicitMode?: AntigravityPermissionMode | null;
  policyRef?: string | null;
  posture?: string | null;
}): AntigravityPolicyMappingResult {
  if (input.explicitMode) {
    switch (input.explicitMode) {
      case "locked":
        return { effectiveMode: "locked", launchPosture: "floor", permissionMode: "locked" };
      case "auto":
        return { effectiveMode: "auto", launchPosture: "auto", permissionMode: "auto" };
      case "full_bypass":
      case "yolo":
        return { effectiveMode: "full_bypass", launchPosture: "full_bypass", permissionMode: "bypass" };
      case "floor":
      case "accept-edits":
      default:
        return { effectiveMode: "accept-edits", launchPosture: "floor", permissionMode: "accept-edits" };
    }
  }

  const trimmedRef = input.policyRef?.trim() ?? null;
  const effectivePosture = input.posture ?? (trimmedRef ? builtinLaunchPosture(trimmedRef) : "floor");

  if (effectivePosture === "full_bypass") {
    return { effectiveMode: "full_bypass", launchPosture: "full_bypass" };
  }
  if (effectivePosture === "auto") {
    return { effectiveMode: "auto", launchPosture: "auto", permissionMode: "auto" };
  }
  if (trimmedRef === "builtin:locked") {
    return { effectiveMode: "locked", launchPosture: "floor", permissionMode: "locked" };
  }
  return { effectiveMode: "accept-edits", launchPosture: "floor" };
}

/** The member's permission policy, else the rig's, with its launch posture. `strict` rethrows an unreadable record. */
function readAntigravityPolicy(
  db: Pick<Database.Database, "prepare">,
  nodeId: string,
  strict = false,
): { ref: string | null; posture: string | null } {
  let row: { member_policy?: string | null; node_posture?: string | null; rig_policy?: string | null; rig_posture?: string | null } | undefined;
  try {
    row = db.prepare(`
      SELECT n.permission_policy AS member_policy,
             n.policy_launch_posture AS node_posture,
             r.permission_policy AS rig_policy,
             r.rig_policy_launch_posture AS rig_posture
      FROM nodes n
      LEFT JOIN rigs r ON r.id = n.rig_id
      WHERE n.id = ?
    `).get(nodeId) as typeof row;
  } catch (error) {
    if (strict) throw error;
    // Minimal test schemas may omit optional columns.
  }
  const memberPolicy = row?.member_policy ?? null;
  const rigPolicy = row?.rig_policy ?? null;
  const nodePosture = row?.node_posture ?? null;
  const posture = memberPolicy !== null
    ? (nodePosture ?? builtinLaunchPosture(memberPolicy))
    : (row?.rig_posture ?? (rigPolicy !== null ? builtinLaunchPosture(rigPolicy) : (nodePosture && nodePosture !== "floor" ? nodePosture : null)));
  return { ref: memberPolicy ?? rigPolicy, posture };
}

export interface AntigravitySwitchPermission {
  /** The seat's own mode this launch uses, or "inherit" when the member's or rig's policy decides. */
  mode: AntigravityPermissionMode | "inherit";
  source: "explicit" | "kept" | "member_or_rig_policy";
  launchPosture: "floor" | "full_bypass" | "auto";
  /** Always concrete, so no launch step falls back to a stored mode this resolution overrode. */
  permissionMode: string;
  antigravityPermissions?: AntigravityPermissionRules;
  antigravityMcp?: AntigravityMcp;
}

/**
 * The complete policy a runtime switch to Antigravity launches with, resolved before anything is staged and while the
 * node still runs another runtime: an explicit mode, else the seat's stored one unless "inherit" was asked for, else
 * the member's or rig's policy. Throws when the stored record or the policy can't be read.
 */
export function resolveAntigravitySwitchPermission(
  db: Pick<Database.Database, "prepare">,
  node: { id: string } & AntigravitySeatKey,
  requested: AntigravityPermissionMode | "inherit" | null,
  openrigHome: string = getOpenRigHome(),
): AntigravitySwitchPermission {
  const record = readAntigravitySeatPermissions(antigravityPermissionsFilePath(node, openrigHome));
  const stored = requested === null ? record?.mode ?? null : null;
  const mode = requested !== null && requested !== "inherit" ? requested : stored;
  const policy = mode === null ? readAntigravityPolicy(db, node.id, true) : { ref: null, posture: null };
  const mapped = mapAntigravityPermissionPolicy({ explicitMode: mode, policyRef: policy.ref, posture: policy.posture });
  return {
    mode: mode ?? "inherit",
    source: stored ? "kept" : mode ? "explicit" : "member_or_rig_policy",
    launchPosture: mapped.launchPosture,
    permissionMode: mapped.permissionMode ?? (mapped.launchPosture === "full_bypass" ? "bypass" : "accept-edits"),
    ...(record?.rules ? { antigravityPermissions: record.rules } : {}),
    ...(record?.mcp ? { antigravityMcp: record.mcp } : {}),
  };
}

/**
 * Derive Antigravity launch overrides (mode/posture/rules/mcp) from per-seat
 * `permissions.json` + DB `permission_policy`, called via a thin hook in
 * `NativePermissionStore.launchOverride`.
 */
export function resolveAntigravityLaunchOverride(
  db: Pick<Database.Database, "prepare">,
  nodeId: string,
  openrigHome: string = getOpenRigHome(),
): {
  launchPosture?: "floor" | "full_bypass" | "auto";
  permissionMode?: string;
  antigravityPermissions?: AntigravityPermissionRules;
  antigravityMcp?: AntigravityMcp;
} {
  const stored = readAntigravitySeatPermissionsForNode(db, nodeId, openrigHome);
  const record = stored?.record ?? null;

  const policy = readAntigravityPolicy(db, nodeId);
  const mapped = mapAntigravityPermissionPolicy({ explicitMode: record?.mode ?? null, policyRef: policy.ref, posture: policy.posture });

  const hasExplicitOrPolicy = Boolean(record?.mode || policy.ref || policy.posture);
  return {
    ...(hasExplicitOrPolicy ? { launchPosture: mapped.launchPosture } : {}),
    ...(mapped.permissionMode ? { permissionMode: mapped.permissionMode } : {}),
    ...(record?.rules ? { antigravityPermissions: record.rules } : {}),
    ...(record?.mcp ? { antigravityMcp: record.mcp } : {}),
  };
}

/** Normalize a local filesystem path to POSIX forward slashes for `agy` `read_file(...)` rules. */
function toAgyRulePath(filePath: string): string {
  const resolved = nodePath.resolve(filePath);
  const withoutDrive = resolved.replace(/^[A-Za-z]:/, "");
  return withoutDrive.replace(/\\/g, "/");
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/**
 * Seat-deterministic OpenRig operational baseline for `permissions.allow`:
 * - `command(rig)` for OpenRig CLI communication
 * - Managed compaction-restore reads under `$OPENRIG_HOME`
 */
export function antigravityBaselineAllowRules(openrigHome?: string): string[] {
  const rules = ["command(rig)"];
  if (openrigHome?.trim()) {
    const compactionDir = toAgyRulePath(nodePath.join(openrigHome, "compaction"));
    const packetDir = toAgyRulePath(nodePath.join(openrigHome, "run", "compaction-restore"));
    rules.push(`read_file(${compactionDir})`, `read_file(${packetDir})`);
  }
  return rules;
}

/**
 * Read ONLY the host safety floor (`permissions.deny`) from
 * `<homeDir>/.gemini/antigravity-cli/settings.json`.
 * Never reads or leaks global `permissions.allow` or `permissions.ask`.
 * Strictly honors injectable `homeDir` or `process.env.HOME`.
 * Treats missing file (ENOENT) as empty; fails closed on any other read error,
 * malformed JSON, or invalid `permissions.deny` shape so host protections are never dropped.
 */
export function readGlobalAntigravityDenyFloor(opts?: {
  homeDir?: string;
  readFile?: (path: string) => string;
}): string[] {
  const homeDir = opts?.homeDir ?? process.env.HOME ?? os.homedir();
  const settingsPath = nodePath.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
  let raw: string;
  try {
    raw = (opts?.readFile ?? ((p: string) => fs.readFileSync(p, "utf-8")))(settingsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new Error(
      `Cannot read global Antigravity settings at ${settingsPath} to enforce host permissions.deny floor (${(error as Error).message}).`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(
      `Malformed global Antigravity settings at ${settingsPath}; refusing to drop host permissions.deny floor (${(error as Error).message}).`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Invalid global Antigravity settings at ${settingsPath}: expected a JSON object.`,
    );
  }
  const permissions = (parsed as Record<string, unknown>).permissions;
  if (permissions === undefined) return [];
  if (!permissions || typeof permissions !== "object" || Array.isArray(permissions)) {
    throw new Error(
      `Invalid permissions block in global Antigravity settings at ${settingsPath}: expected an object.`,
    );
  }
  const deny = (permissions as Record<string, unknown>).deny;
  if (deny === undefined) return [];
  if (!Array.isArray(deny)) {
    throw new Error(
      `Invalid permissions.deny in global Antigravity settings at ${settingsPath}: expected an array of rule strings.`,
    );
  }
  const validRules: string[] = [];
  for (let i = 0; i < deny.length; i++) {
    const entry = deny[i];
    if (typeof entry !== "string" || entry.trim().length === 0 || /[\0\r\n]/.test(entry)) {
      throw new Error(
        `Invalid permissions.deny[${i}] in global Antigravity settings at ${settingsPath}: expected a non-empty single-line string.`,
      );
    }
    validRules.push(entry);
  }
  return dedupeStrings(validRules);
}

/**
 * Compile all three `permissions` arrays (`allow`, `ask`, `deny`) for per-seat `--settings`:
 * - Always emits all 3 arrays so omitted keys never inherit global `permissions.allow`.
 * - `allow` = OpenRig baseline + seat `allow` rules (never global `allow`).
 * - `ask` = seat `ask` rules (never global `ask`).
 * - `deny` = global host safety floor (`permissions.deny`) ∪ seat `deny` rules.
 */
export function compileAntigravitySettingsPermissions(input: {
  openrigHome?: string;
  seatRules?: Partial<AntigravityPermissionRules> | null;
  homeDir?: string;
  readFile?: (path: string) => string;
}): AntigravityPermissionRules {
  const baselineAllow = antigravityBaselineAllowRules(input.openrigHome);
  const globalDenyFloor = readGlobalAntigravityDenyFloor({
    homeDir: input.homeDir,
    readFile: input.readFile,
  });

  return {
    allow: dedupeStrings([...baselineAllow, ...(input.seatRules?.allow ?? [])]),
    ask: dedupeStrings([...(input.seatRules?.ask ?? [])]),
    deny: dedupeStrings([...globalDenyFloor, ...(input.seatRules?.deny ?? [])]),
  };
}

export interface ApplyAntigravitySetPermissionsSeat {
  nodeId: string;
  rigId: string;
  rigName: string;
  logicalId: string;
  runtime?: string | null;
}

export interface ApplyAntigravitySetPermissionsInput<
  TSeat extends ApplyAntigravitySetPermissionsSeat = ApplyAntigravitySetPermissionsSeat,
> {
  db: Database.Database;
  eventBus: EventBus;
  seat: TSeat;
  mode?: string;
  rules?: unknown;
  antigravityMcp?: string;
  actor: string;
  reason: string;
  openrigHome?: string;
  /** A caller whose own transaction this joins: it notifies after its commit, and undoes the file if that fails. */
  within?: { deferNotify: (event: PersistedEvent) => void; onReplaced: (undo: () => void) => void };
}

/**
 * Persist per-seat Antigravity permission changes (`mode`, `rules`, or `mcp`) strictly
 * in `$OPENRIG_HOME/state/seats/<rig>/<logicalId>/antigravity/permissions.json` with
 * an audit event on `eventBus`. Zero writes to SQLite `node_permission_selections`.
 */
export function applyAntigravitySetPermissions<TSeat extends ApplyAntigravitySetPermissionsSeat>(
  input: ApplyAntigravitySetPermissionsInput<TSeat>,
):
  | { ok: true; seat: TSeat; from: unknown; to: unknown; changed: boolean; effect: string }
  | { ok: false; code: "permission_selection_refused"; message: string } {
  const openrigHome = input.openrigHome ?? getOpenRigHome();
  const filePath = antigravityPermissionsFilePath(
    { rigId: input.seat.rigId, logicalId: input.seat.logicalId },
    openrigHome,
  );

  try {
    // Fail closed if existing permissions.json is corrupt or unreadable so partial updates
    // never silently wipe unrelated deny rules or MCP opt-out restrictions.
    const existing = readAntigravitySeatPermissions(filePath);
    let previousRaw: Buffer | null = null;
    if (existing !== null) {
      previousRaw = fs.readFileSync(filePath);
    }

    const base: AntigravitySeatPermissionsRecord = existing ?? {
      schema: ANTIGRAVITY_PERMISSIONS_SCHEMA,
    };

    let from: unknown;
    let to: unknown;
    let next: AntigravitySeatPermissionsRecord;
    let eventType: "node.permission_rules_changed" | "node.permissions_changed";
    let effect: string;

    if (input.rules !== undefined) {
      const validatedRules = validateAntigravityPermissionRules(input.rules, "antigravity_permissions");
      from = base.rules ?? null;
      to = validatedRules;
      next = {
        ...base,
        schema: ANTIGRAVITY_PERMISSIONS_SCHEMA,
        rules: validatedRules,
        updatedAt: new Date().toISOString(),
        actor: input.actor,
        reason: input.reason,
      };
      eventType = "node.permission_rules_changed";
      effect = "Antigravity permission rules were saved to per-seat permissions.json and apply at the next separately authorized managed launch or resume. The running process and history are unchanged.";
    } else if (input.antigravityMcp !== undefined) {
      const trimmed = input.antigravityMcp.trim();
      const nextMcp: AntigravityMcp | null = trimmed === "inherit" ? null : validateAntigravityMcp(trimmed, "antigravity_mcp");
      from = base.mcp ?? null;
      to = nextMcp;
      next = {
        ...base,
        schema: ANTIGRAVITY_PERMISSIONS_SCHEMA,
        ...(nextMcp !== null ? { mcp: nextMcp } : { mcp: null }),
        updatedAt: new Date().toISOString(),
        actor: input.actor,
        reason: input.reason,
      };
      eventType = "node.permissions_changed";
      effect = nextMcp === "none"
        ? "Antigravity MCP opt-out (inheritMcp: false) was saved to per-seat permissions.json and applies at the next separately authorized managed launch or resume."
        : "Antigravity MCP setting cleared to inherit (inheritMcp: true) in per-seat permissions.json and applies at the next separately authorized managed launch or resume.";
    } else if (input.mode !== undefined) {
      const trimmed = input.mode.trim();
      const nextMode: AntigravityPermissionMode | null = trimmed === "inherit"
        ? null
        : validateAntigravityPermissionMode(trimmed, "mode");
      from = base.mode ? { runtime: "antigravity", mode: base.mode } : null;
      to = nextMode ? { runtime: "antigravity", mode: nextMode } : null;
      next = {
        ...base,
        schema: ANTIGRAVITY_PERMISSIONS_SCHEMA,
        ...(nextMode !== null ? { mode: nextMode } : { mode: null }),
        updatedAt: new Date().toISOString(),
        actor: input.actor,
        reason: input.reason,
      };
      eventType = "node.permissions_changed";
      effect = "Antigravity permission mode was saved to per-seat permissions.json and applies at the next separately authorized managed launch or resume. The running process, rules, and history are unchanged.";
    } else {
      return { ok: false, code: "permission_selection_refused", message: "Choose one of mode, rules/antigravityPermissions, or antigravityMcp." };
    }

    const changed = JSON.stringify(from) !== JSON.stringify(to);
    let persisted: PersistedEvent | null = null;
    if (changed) {
      const validatedNext = validateStoredRecord(next, filePath);
      const nextPayload = `${JSON.stringify(validatedNext, null, 2)}\n`;
      assertSafePermissionsFilePath(filePath);
      const dir = nodePath.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      assertSafePermissionsFilePath(filePath);
      const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
      const event: RigEvent = eventType === "node.permission_rules_changed"
        ? {
            type: "node.permission_rules_changed",
            rigId: input.seat.rigId,
            nodeId: input.seat.nodeId,
            from,
            to,
            actor: input.actor,
            reason: input.reason,
            effect: "future_launches_only",
          }
        : {
            type: "node.permissions_changed",
            rigId: input.seat.rigId,
            nodeId: input.seat.nodeId,
            from,
            to,
            actor: input.actor,
            reason: input.reason,
            source: "seat_selection",
            effect: "future_launches_only",
          };

      const undo = () => {
        try {
          if (previousRaw !== null) {
            const restoreTmp = `${filePath}.restore.${process.pid}.${randomUUID()}.tmp`;
            fs.writeFileSync(restoreTmp, previousRaw, { flag: "wx" });
            fs.renameSync(restoreTmp, filePath);
          } else {
            fs.unlinkSync(filePath);
          }
        } catch {
          // best-effort rollback when SQLite commit fails after file swap
        }
      };
      let replaced = false;
      let committed = false;
      try {
        fs.writeFileSync(tmp, nextPayload, { encoding: "utf-8", flag: "wx" });
        persisted = input.db.transaction(() => {
          const ev = input.eventBus.persistWithinTransaction(event);
          assertSafePermissionsFilePath(filePath);
          fs.renameSync(tmp, filePath);
          replaced = true;
          return ev;
        })();
        committed = true;
        input.within?.onReplaced(undo);
      } catch (error) {
        if (replaced && !committed) undo();
        throw error;
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* ignore ENOENT after rename */ }
      }
    }
    if (persisted && input.within) {
      input.within.deferNotify(persisted);
    } else if (persisted) {
      try {
        input.eventBus.notifySubscribers(persisted);
      } catch {
        // Post-commit notification errors must not misreport a committed mutation as refused.
      }
    }
    return { ok: true, seat: input.seat, from, to, changed, effect };
  } catch (error) {
    return { ok: false, code: "permission_selection_refused", message: (error as Error).message };
  }
}
