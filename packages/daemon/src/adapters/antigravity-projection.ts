// Per-seat Antigravity (--agent) projection, Shared-CWD guidance/skills/hooks
// materialization, and non-destructive ~/.gemini/config/agents.json registration.
//
// Invariants:
// - Never writes repo-root AGENTS.md, GEMINI.md, .agents/, or CLAUDE.local.md.
// - Never writes global ~/.gemini/config/hooks.json.
// - Honors injectable homeDir / process.env.HOME so tests never touch real ~/.gemini.
// - Explicit 15 valid core tools; NEVER lists call_mcp_tool, list_resources,
//   read_resource, or swarm (which crash agy 1.6.4 executor startup with exit 3).
// - All hooks.json matchers are strict valid Go RE2 regexes (never "*").

import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { stringify as stringifyYaml } from "yaml";
import {
  damagedManagedBlockNote,
  findManagedBlocks,
  isPerSeatRoleGuidance,
  managedBlockText,
  mergeManagedBlockText,
  perSeatRoleSkipWarning,
  unpairedMarkerNote,
} from "../domain/managed-blocks.js";
import type { ProjectionEntry, ProjectionPlan } from "../domain/projection-planner.js";
import { isGitMetadataPath } from "../domain/resource-file-path.js";
import type { NodeBinding, ProjectionResult } from "../domain/runtime-adapter.js";
import {
  insideSeatStorage,
  seatRootOfSkills,
  seatSkillPaths,
  seatSkillWriteRefusal,
  writeInsideSeatStorage,
} from "../domain/seat-skill-storage.js";

/** Explicit 15 valid core tools accepted by `agy 1.6.4` custom `--agent` executor registry. */
export const ANTIGRAVITY_CORE_TOOLS = [
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
  "manage_task",
  "search_web",
  "ask_question",
  "schedule",
  "invoke_subagent",
  "define_subagent",
  "send_message",
  "manage_subagents",
  "generate_image",
  "update_steps",
  "run_workflow",
] as const;

/** Tools that crash `agy 1.6.4` custom `--agent` startup with exit 3 (`unknown component`). */
export const ANTIGRAVITY_BANNED_TOOLS = [
  "call_mcp_tool",
  "list_resources",
  "read_resource",
  "swarm",
] as const;

const BANNED_TOOL_SET = new Set<string>(ANTIGRAVITY_BANNED_TOOLS);

/** Chunk threshold (20 KB) staying safely beneath `agy`'s 24 KB per-rule file limit. */
export const ANTIGRAVITY_RULE_MAX_BYTES = 20 * 1024;

export const ANTIGRAVITY_RULE_FRONTMATTER = "---\ntrigger: always_on\n---\n\n";

const RULE_FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)*/;

export interface AntigravitySeatIdentity {
  rigId: string;
  logicalId: string;
  rigName?: string | null;
}

export interface AntigravitySeatStoragePaths {
  seatRoot: string;
  guidancePath: string;
  skillsDir: string;
  hooksPath: string;
  settingsPath: string;
  permissionsPath: string;
  agentsDir: string;
  agentName: string;
  agentFilePath: string;
}

export interface AntigravityProjectionFsOps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  copyFile?(source: string, destination: string): void;
  listFiles?(dirPath: string): string[];
  removeFile?(path: string): void;
  realpath?(path: string): string;
}

const DEFAULT_DISK_FS_OPS = new WeakSet<AntigravityProjectionFsOps>();

export function defaultAntigravityProjectionFsOps(): AntigravityProjectionFsOps {
  const ops: AntigravityProjectionFsOps = {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    writeFile: (p, c) => fs.writeFileSync(p, c, "utf-8"),
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src, dest) => fs.copyFileSync(src, dest),
    listFiles: (dir) =>
      fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => nodePath.relative(dir, nodePath.join(entry.parentPath, entry.name))),
    removeFile: (p) => {
      try { fs.unlinkSync(p); } catch { /* ignore ENOENT */ }
    },
    realpath: (p) => fs.realpathSync(p),
  };
  DEFAULT_DISK_FS_OPS.add(ops);
  return ops;
}

function isCanonicalSeatsLayout(root: string): boolean {
  const resolved = nodePath.resolve(root);
  const anchor = nodePath.dirname(nodePath.dirname(nodePath.dirname(resolved)));
  return nodePath.basename(anchor) === "seats";
}

function isPathContainedWithoutSymlinks(anchor: string, target: string, kind: "file" | "folder"): boolean {
  const base = nodePath.resolve(anchor);
  const resolved = nodePath.resolve(target);
  const relative = nodePath.relative(base, resolved);
  if (relative === "" && kind === "file") return false;
  if (relative === ".." || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) return false;
  const parts = relative === "" ? [] : relative.split(nodePath.sep);
  const chain = [base, ...parts.map((_, i) => nodePath.join(base, ...parts.slice(0, i + 1)))];
  for (let i = 0; i < chain.length; i++) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(chain[i]!);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (stat.isSymbolicLink()) return false;
    const last = i === chain.length - 1;
    if (!last || kind === "folder" ? !stat.isDirectory() : !stat.isFile()) return false;
  }
  return true;
}

export function assertAntigravitySeatFileSafe(
  seatRoot: string,
  target: string,
  opts?: { skillsRoot?: string; seatSkillsRefused?: string },
): void {
  if (opts?.seatSkillsRefused) {
    throw new Error(opts.seatSkillsRefused);
  }
  if (opts?.skillsRoot && isCanonicalSeatsLayout(seatRoot)) {
    const refusal = seatSkillWriteRefusal(opts.skillsRoot, target);
    if (refusal) throw new Error(refusal);
  }
  const safe = isCanonicalSeatsLayout(seatRoot)
    ? insideSeatStorage(seatRoot, target)
    : isPathContainedWithoutSymlinks(seatRoot, target, "file");
  if (!safe) {
    throw new Error(`${target} is not inside this seat's storage (a link on the way); not written`);
  }
}

export function writeSafeAntigravitySeatFile(
  seatRoot: string,
  target: string,
  content: string | Buffer,
  fsOps?: AntigravityProjectionFsOps,
  opts?: { skillsRoot?: string; seatSkillsRefused?: string; mode?: number },
): void {
  assertAntigravitySeatFileSafe(seatRoot, target, opts);
  const useDirectDisk = !fsOps || DEFAULT_DISK_FS_OPS.has(fsOps);
  if (useDirectDisk) {
    if (isCanonicalSeatsLayout(seatRoot)) {
      writeInsideSeatStorage(seatRoot, target, content, opts?.mode);
      return;
    }
    const base = nodePath.resolve(seatRoot);
    fs.mkdirSync(base, { recursive: true });
    if (!isPathContainedWithoutSymlinks(base, base, "folder")) {
      throw new Error(`${base} is not a folder OpenRig can write seat storage in`);
    }
    let current = base;
    const relDir = nodePath.relative(base, nodePath.dirname(nodePath.resolve(target)));
    if (relDir) {
      for (const part of relDir.split(nodePath.sep)) {
        current = nodePath.join(current, part);
        try { fs.mkdirSync(current); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`${current} is not a folder inside this seat's storage`);
        }
      }
    }
    const tmp = `${target}.openrig-${process.pid}-${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, content, { flag: "wx", ...(opts?.mode !== undefined ? { mode: opts.mode } : {}) });
    try {
      if (opts?.mode !== undefined) fs.chmodSync(tmp, opts.mode);
      let exists = false;
      try { fs.lstatSync(target); exists = true; } catch { exists = false; }
      if (exists) fs.renameSync(tmp, target);
      else fs.linkSync(tmp, target);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    return;
  }
  fsOps.mkdirp(nodePath.dirname(target));
  fsOps.writeFile(target, typeof content === "string" ? content : content.toString("utf-8"));
}

function sanitizeAgentSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || "seat";
}

function sanitizeSessionSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9@._-]/g, "_");
}

/**
 * Deterministic, collision-resistant per-seat `--agent` identifier:
 * `openrig-<rig>-<seat>-<hash8>` derived from the complete un-normalized identity.
 */
export function antigravityAgentName(identity: {
  rigId?: string | null;
  rig?: string | null;
  seat?: string | null;
  sessionName?: string | null;
}): string {
  if ((identity.rig?.trim() || identity.rigId?.trim()) && identity.seat?.trim()) {
    const rigLabel = identity.rig?.trim() || identity.rigId!.trim();
    const rigKey = identity.rigId?.trim() || rigLabel;
    const seatKey = identity.seat.trim();
    const hash = createHash("sha256").update(`${rigKey}\0${seatKey}`).digest("hex").slice(0, 8);
    return `openrig-${sanitizeAgentSegment(rigLabel)}-${sanitizeAgentSegment(seatKey)}-${hash}`;
  }
  const session = identity.sessionName?.trim() ?? "";
  const hash = createHash("sha256").update(`session\0${session || "seat"}`).digest("hex").slice(0, 8);
  const atIndex = session.lastIndexOf("@");
  if (atIndex > 0 && atIndex < session.length - 1) {
    const seatPart = session.slice(0, atIndex);
    const rigPart = session.slice(atIndex + 1);
    return `openrig-${sanitizeAgentSegment(rigPart)}-${sanitizeAgentSegment(seatPart)}-${hash}`;
  }
  return `openrig-${sanitizeAgentSegment(session || "seat")}-${hash}`;
}

/**
 * Resolve per-seat Antigravity storage under
 * `$OPENRIG_HOME/state/seats/<rig>/<logicalId>/antigravity/`
 * and generated agent file under `$OPENRIG_HOME/state/antigravity-agents/openrig-<rig>-<seat>.md`.
 */
export function resolveAntigravitySeatStoragePaths(input: {
  openrigHome?: string;
  stateRoot?: string;
  agentsDir?: string;
  seatIdentity?: AntigravitySeatIdentity | null;
  seatSkillsRoot?: string | null;
  sessionName?: string | null;
}): AntigravitySeatStoragePaths {
  const openrigHome = input.openrigHome?.trim() ? nodePath.resolve(input.openrigHome) : undefined;
  let seatRoot: string;
  let skillsDir: string;

  if (input.seatSkillsRoot?.trim()) {
    skillsDir = nodePath.resolve(input.seatSkillsRoot);
    seatRoot = seatRootOfSkills(skillsDir);
  } else if (input.seatIdentity && openrigHome) {
    const skillPaths = seatSkillPaths(
      { rigId: input.seatIdentity.rigId, logicalId: input.seatIdentity.logicalId, runtime: "antigravity" },
      openrigHome,
    );
    seatRoot = skillPaths.root;
    skillsDir = skillPaths.skillsRoot;
  } else if (input.stateRoot) {
    seatRoot = nodePath.join(nodePath.resolve(input.stateRoot), sanitizeSessionSegment(input.sessionName || "seat"));
    skillsDir = nodePath.join(seatRoot, "skills");
  } else if (openrigHome) {
    seatRoot = nodePath.join(openrigHome, "state", "antigravity", sanitizeSessionSegment(input.sessionName || "seat"));
    skillsDir = nodePath.join(seatRoot, "skills");
  } else {
    throw new Error("Antigravity seat storage requires openrigHome, stateRoot, or seatSkillsRoot");
  }

  const agentsDir = input.agentsDir
    ? nodePath.resolve(input.agentsDir)
    : openrigHome
      ? nodePath.join(openrigHome, "state", "antigravity-agents")
      : nodePath.join(nodePath.dirname(nodePath.resolve(input.stateRoot ?? seatRoot)), "antigravity-agents");

  const agentName = antigravityAgentName({
    rigId: input.seatIdentity?.rigId ?? null,
    rig: input.seatIdentity?.rigName ?? input.seatIdentity?.rigId ?? null,
    seat: input.seatIdentity?.logicalId ?? null,
    sessionName: input.sessionName ?? null,
  });

  return {
    seatRoot,
    guidancePath: nodePath.join(seatRoot, "guidance.md"),
    skillsDir,
    hooksPath: nodePath.join(seatRoot, "hooks.json"),
    settingsPath: nodePath.join(seatRoot, "settings.json"),
    permissionsPath: nodePath.join(seatRoot, "permissions.json"),
    agentsDir,
    agentName,
    agentFilePath: nodePath.join(agentsDir, `${agentName}.md`),
  };
}

/** Guidance chunk file path for 1-based index (`guidance.md`, `guidance-2.md`, ...). */
export function antigravityGuidanceChunkPath(guidancePath: string, chunkIndex: number): string {
  if (chunkIndex <= 1) return guidancePath;
  const dir = nodePath.dirname(guidancePath);
  const ext = nodePath.extname(guidancePath) || ".md";
  const base = nodePath.basename(guidancePath, ext);
  return nodePath.join(dir, `${base}-${chunkIndex}${ext}`);
}

/** List all existing guidance rule files (`guidance.md`, `guidance-2.md`, ...) in order. */
export function listAntigravityGuidanceFiles(
  guidancePath: string,
  fsOps: Pick<AntigravityProjectionFsOps, "exists"> = defaultAntigravityProjectionFsOps(),
): string[] {
  const files: string[] = [];
  if (!fsOps.exists(guidancePath)) return files;
  files.push(nodePath.resolve(guidancePath));
  for (let i = 2; ; i++) {
    const next = antigravityGuidanceChunkPath(guidancePath, i);
    if (!fsOps.exists(next)) break;
    files.push(nodePath.resolve(next));
  }
  return files;
}

function stripRuleFrontmatter(content: string): string {
  return content.replace(RULE_FRONTMATTER_RE, "");
}

function splitUtf8ByMaxBytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return [text];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf-8");
    if (currentBytes + charBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = char;
      currentBytes = charBytes;
    } else {
      current += char;
      currentBytes += charBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Split combined guidance body into chunks where every chunk plus its
 * `trigger: always_on` frontmatter stays `<= maxBytes` (default 20 KB).
 */
export function splitAntigravityGuidanceBody(
  body: string,
  maxBytes: number = ANTIGRAVITY_RULE_MAX_BYTES,
): string[] {
  const headerBytes = Buffer.byteLength(ANTIGRAVITY_RULE_FRONTMATTER, "utf-8");
  const trailingNewlineBytes = 1;
  const maxBodyBytes = Math.max(256, maxBytes - headerBytes - trailingNewlineBytes);
  const normalized = body.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];
  if (Buffer.byteLength(normalized, "utf-8") <= maxBodyBytes) return [normalized];

  // Prefer splitting on paragraph boundaries (`\n\n`), then single line boundaries (`\n`),
  // then code-point-safe UTF-8 byte boundaries if a single line still exceeds the limit.
  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";

  const pushPiece = (piece: string, separator: string): void => {
    if (!piece) return;
    if (!current) {
      if (Buffer.byteLength(piece, "utf-8") <= maxBodyBytes) {
        current = piece;
        return;
      }
      const lines = piece.split("\n");
      for (const line of lines) {
        if (Buffer.byteLength(line, "utf-8") <= maxBodyBytes) {
          pushPiece(line, "\n");
        } else {
          for (const slice of splitUtf8ByMaxBytes(line, maxBodyBytes)) {
            if (current) {
              chunks.push(current);
              current = "";
            }
            chunks.push(slice);
          }
        }
      }
      return;
    }

    const candidate = `${current}${separator}${piece}`;
    if (Buffer.byteLength(candidate, "utf-8") <= maxBodyBytes) {
      current = candidate;
      return;
    }
    chunks.push(current);
    current = "";
    pushPiece(piece, separator);
  };

  for (const para of paragraphs) {
    pushPiece(para, "\n\n");
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Idempotently merge a managed guidance block into per-seat `guidance.md`
 * (using OpenRig managed-block markers), reassembling any prior numbered chunks
 * first so repeated startup deliveries never duplicate content, then writing
 * `trigger: always_on` rule files chunked to `<= 20 KB` each.
 */
export function mergeAntigravityGuidanceBlock(
  fsOps: AntigravityProjectionFsOps,
  guidancePath: string,
  blockId: string,
  content: string,
  opts?: {
    replaceBlockIds?: readonly string[];
    maxBytes?: number;
    seatRoot?: string;
  },
): { ok: boolean; files: string[]; warnings: string[] } {
  const seatRoot = opts?.seatRoot ?? nodePath.dirname(nodePath.resolve(guidancePath));
  assertAntigravitySeatFileSafe(seatRoot, guidancePath);

  const warnings: string[] = [];
  const existingFiles = listAntigravityGuidanceFiles(guidancePath, fsOps);
  for (const file of existingFiles) {
    assertAntigravitySeatFileSafe(seatRoot, file);
  }
  const combinedExisting = existingFiles
    .map((file) => stripRuleFrontmatter(fsOps.readFile(file)).trim())
    .filter((part) => part.length > 0)
    .join("\n\n");

  const block = managedBlockText(blockId, content);
  let nextCombined: string;
  if (!combinedExisting) {
    nextCombined = block;
  } else {
    const merged = mergeManagedBlockText(combinedExisting, blockId, block, opts?.replaceBlockIds ?? []);
    if (merged === null) {
      warnings.push(damagedManagedBlockNote(guidancePath, blockId));
      return { ok: false, files: existingFiles, warnings };
    }
    if (findManagedBlocks(combinedExisting, blockId).unpaired > 0) {
      warnings.push(unpairedMarkerNote(guidancePath, blockId));
    }
    nextCombined = merged;
  }

  const maxBytes = opts?.maxBytes ?? ANTIGRAVITY_RULE_MAX_BYTES;
  const chunks = splitAntigravityGuidanceBody(nextCombined, maxBytes);

  const writtenFiles: string[] = [];
  for (let i = 0; i < chunks.length; i++) {
    const target = antigravityGuidanceChunkPath(guidancePath, i + 1);
    const rendered = `${ANTIGRAVITY_RULE_FRONTMATTER}${chunks[i]!}\n`;
    writeSafeAntigravitySeatFile(seatRoot, target, rendered, fsOps);
    writtenFiles.push(nodePath.resolve(target));
  }

  // Clean up any stale trailing chunks when content shrank (without following symlinks).
  for (let i = chunks.length + 1; ; i++) {
    const stale = antigravityGuidanceChunkPath(guidancePath, i);
    if (!fsOps.exists(stale)) break;
    assertAntigravitySeatFileSafe(seatRoot, stale);
    if (fsOps.removeFile) {
      fsOps.removeFile(stale);
    } else {
      try { fs.unlinkSync(stale); } catch { /* ignore */ }
    }
  }

  return { ok: true, files: writtenFiles, warnings };
}

/** Validate that a hook `matcher` is a valid Go RE2 regex (strictly rejecting `"*"` and bare quantifiers). */
export function validateGoRegexMatcher(matcher: string): { ok: true } | { ok: false; reason: string } {
  if (matcher === "") return { ok: true };
  if (matcher === "*") {
    return { ok: false, reason: 'matcher "*" is an invalid Go RE2 regex (missing argument to repetition operator); use ".*" or an exact pattern' };
  }
  if (/^[*+?]/.test(matcher) || /(?<!\\)[|(][*+?]/.test(matcher)) {
    return { ok: false, reason: `matcher ${JSON.stringify(matcher)} starts a group or pattern with a bare quantifier, which Go RE2 rejects` };
  }
  try {
    // Strip leading Go RE2 inline flags like (?i) before JS RegExp syntax verification.
    const jsCompatible = matcher.replace(/^\(\?[imsU-]+\)/, "");
    // eslint-disable-next-line no-new
    new RegExp(jsCompatible);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: `matcher ${JSON.stringify(matcher)} is not a valid regex: ${(error as Error).message}` };
  }
}

/** Assert every `matcher` in an Antigravity `hooks.json` object is a valid Go RE2 regex. */
export function assertValidAntigravityHooksManifest(manifest: unknown): void {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("Antigravity hooks.json must be a top-level JSON object");
  }
  for (const [hookName, def] of Object.entries(manifest as Record<string, unknown>)) {
    if (!def || typeof def !== "object" || Array.isArray(def)) {
      throw new Error(`Antigravity hooks.json entry "${hookName}" must be an object`);
    }
    const hookDef = def as Record<string, unknown>;
    for (const toolEvent of ["PreToolUse", "PostToolUse"] as const) {
      const groups = hookDef[toolEvent];
      if (groups === undefined) continue;
      if (!Array.isArray(groups)) {
        throw new Error(`Antigravity hooks.json ${hookName}.${toolEvent} must be an array`);
      }
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i] as Record<string, unknown> | null;
        if (!group || typeof group !== "object") continue;
        if (typeof group.matcher === "string") {
          const check = validateGoRegexMatcher(group.matcher);
          if (!check.ok) {
            throw new Error(`Antigravity hooks.json ${hookName}.${toolEvent}[${i}]: ${check.reason}`);
          }
        }
      }
    }
  }
}

export function shippedOpenRigCorePluginDir(): string {
  return nodePath.resolve(import.meta.dirname, "../../assets/plugins/openrig-core");
}

function replaceTemplateTokens(value: unknown, pluginRoot: string, nodeExecutable?: string): unknown {
  if (typeof value === "string") {
    let next = value.replaceAll("${OPENRIG_PLUGIN_ROOT}", pluginRoot);
    if (nodeExecutable?.trim()) {
      next = next.replaceAll("${OPENRIG_NODE:-node}", `\${OPENRIG_NODE:-${nodeExecutable.trim()}}`);
    }
    return next;
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceTemplateTokens(item, pluginRoot, nodeExecutable));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = replaceTemplateTokens(v, pluginRoot, nodeExecutable);
    }
    return out;
  }
  return value;
}

/**
 * Materialize per-seat `hooks.json` from `openrig-core/hooks/antigravity.json`.
 * Never writes to global `~/.gemini/config/hooks.json`.
 */
export function materializeAntigravityHooksJson(input: {
  targetHooksPath: string;
  pluginRoot?: string;
  templatePath?: string;
  nodeExecutable?: string;
  fsOps?: AntigravityProjectionFsOps;
}): string {
  const fsOps = input.fsOps ?? defaultAntigravityProjectionFsOps();
  const shippedRoot = shippedOpenRigCorePluginDir();
  const candidatePluginRoot = input.pluginRoot && fsOps.exists(nodePath.join(input.pluginRoot, "hooks", "scripts", "activity-relay.cjs"))
    ? nodePath.resolve(input.pluginRoot)
    : shippedRoot;
  const templatePath = input.templatePath
    ?? (input.pluginRoot && fsOps.exists(nodePath.join(input.pluginRoot, "hooks", "antigravity.json"))
      ? nodePath.join(nodePath.resolve(input.pluginRoot), "hooks", "antigravity.json")
      : nodePath.join(shippedRoot, "hooks", "antigravity.json"));

  const rawTemplate = fsOps.readFile(templatePath);
  const parsed = JSON.parse(rawTemplate) as unknown;
  const materialized = replaceTemplateTokens(parsed, candidatePluginRoot, input.nodeExecutable);
  assertValidAntigravityHooksManifest(materialized);

  const seatRoot = nodePath.dirname(nodePath.resolve(input.targetHooksPath));
  writeSafeAntigravitySeatFile(seatRoot, input.targetHooksPath, `${JSON.stringify(materialized, null, 2)}\n`, fsOps);
  return nodePath.resolve(input.targetHooksPath);
}

/** List sorted absolute skill directories under `skillsDir` that contain a `SKILL.md`. */
export function listAntigravitySkillDirs(
  skillsDir: string,
  fsOps: Pick<AntigravityProjectionFsOps, "exists" | "listFiles"> = defaultAntigravityProjectionFsOps(),
): string[] {
  if (!fsOps.exists(skillsDir)) return [];
  const resolvedRoot = nodePath.resolve(skillsDir);
  if (fsOps.listFiles) {
    try {
      const topDirs = new Set<string>();
      for (const rel of fsOps.listFiles(resolvedRoot)) {
        const parts = rel.split(/[\\/]/);
        if (parts.length >= 2 && parts[0]) {
          topDirs.add(parts[0]);
        }
      }
      return [...topDirs]
        .sort()
        .map((id) => nodePath.join(resolvedRoot, id))
        .filter((dir) => fsOps.exists(nodePath.join(dir, "SKILL.md")));
    } catch {
      return [];
    }
  }
  try {
    return fs.readdirSync(resolvedRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => nodePath.join(resolvedRoot, entry.name))
      .filter((dir) => fsOps.exists(nodePath.join(dir, "SKILL.md")))
      .sort();
  } catch {
    return [];
  }
}

export interface RenderAntigravityAgentInput {
  agentName: string;
  description?: string;
  inheritMcp: boolean;
  hooksPaths?: readonly string[];
  rulesPaths?: readonly string[];
  skillsPaths?: readonly string[];
  tools?: readonly string[];
  body?: string;
}

/**
 * Render a custom Antigravity `--agent` Markdown definition with YAML frontmatter.
 * Enforces `mainAgent: true`, `subagent: false`, explicit 15 valid core tools,
 * zero banned tools, and absolute paths for `hooks:`, `rules:`, and `skills:`.
 */
export function renderAntigravityAgentMarkdown(input: RenderAntigravityAgentInput): string {
  const tools = [...(input.tools ?? ANTIGRAVITY_CORE_TOOLS)];
  for (const tool of tools) {
    if (BANNED_TOOL_SET.has(tool)) {
      throw new Error(`Antigravity --agent definition must never list banned tool "${tool}" (crashes agy executor startup)`);
    }
  }

  const hooks = [...new Set((input.hooksPaths ?? []).map((p) => nodePath.resolve(p)))];
  const rules = [...new Set((input.rulesPaths ?? []).map((p) => nodePath.resolve(p)))];
  const skills = [...new Set((input.skillsPaths ?? []).map((p) => nodePath.resolve(p)))];

  const frontmatter: Record<string, unknown> = {
    name: input.agentName,
    description: input.description ?? `OpenRig managed Antigravity seat (${input.agentName})`,
    mainAgent: true,
    subagent: false,
    inheritMcp: input.inheritMcp,
    tools,
    ...(hooks.length > 0 ? { hooks } : {}),
    ...(rules.length > 0 ? { rules } : {}),
    ...(skills.length > 0 ? { skills } : {}),
  };

  const yamlText = stringifyYaml(frontmatter, { lineWidth: 0 }).trimEnd();
  const body = (input.body ?? `You are an OpenRig managed seat (${input.agentName}). Follow your seat rules, skills, and startup instructions.`).trim();
  return `---\n${yamlText}\n---\n\n${body}\n`;
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return nodePath.resolve(homeDir);
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return nodePath.resolve(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function canonicalManifestEntryPath(rawPath: string, manifestDir: string, homeDir: string): string {
  const expanded = expandHomePath(rawPath, homeDir);
  const resolved = nodePath.isAbsolute(expanded) ? nodePath.resolve(expanded) : nodePath.resolve(manifestDir, expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Idempotently and non-destructively register `$OPENRIG_HOME/state/antigravity-agents`
 * in `<homeDir>/.gemini/config/agents.json`, preserving all existing user entries and keys.
 * Strictly honors injectable `homeDir` and `process.env.HOME` so tests never touch real `~/.gemini`.
 */
export function registerAntigravityAgentsDir(input: {
  agentsDir: string;
  homeDir?: string;
}): { changed: boolean; manifestPath: string; registeredPath: string } {
  const homeDir = input.homeDir ?? process.env.HOME ?? os.homedir();
  const configDir = nodePath.join(homeDir, ".gemini", "config");
  const manifestPath = nodePath.join(configDir, "agents.json");
  const resolvedAgentsDir = nodePath.resolve(input.agentsDir);
  const canonicalTarget = (() => {
    try { return fs.realpathSync(resolvedAgentsDir); } catch { return resolvedAgentsDir; }
  })();

  let doc: Record<string, unknown> = {};
  if (fs.existsSync(manifestPath)) {
    const raw = fs.readFileSync(manifestPath, "utf-8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Cannot register Antigravity agents directory: ${manifestPath} is not valid JSON (${(error as Error).message})`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Cannot register Antigravity agents directory: ${manifestPath} must contain a JSON object`);
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }

  const existingEntries = Array.isArray(doc.entries) ? [...(doc.entries as unknown[])] : [];
  if (doc.entries !== undefined && !Array.isArray(doc.entries)) {
    throw new Error(`Cannot register Antigravity agents directory: ${manifestPath} "entries" field must be an array`);
  }

  const alreadyRegistered = existingEntries.some((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const entryPath = (entry as Record<string, unknown>).path;
    if (typeof entryPath !== "string" || !entryPath.trim()) return false;
    return entryPath === resolvedAgentsDir
      || canonicalManifestEntryPath(entryPath, configDir, homeDir) === canonicalTarget;
  });

  if (alreadyRegistered) {
    return { changed: false, manifestPath, registeredPath: resolvedAgentsDir };
  }

  existingEntries.push({ path: resolvedAgentsDir });
  doc.entries = existingEntries;

  fs.mkdirSync(configDir, { recursive: true });
  const tmp = `${manifestPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf-8");
    fs.renameSync(tmp, manifestPath);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }

  return { changed: true, manifestPath, registeredPath: resolvedAgentsDir };
}

/**
 * Materialize the seat's `--agent` `.md` file under `$OPENRIG_HOME/state/antigravity-agents/`
 * and register that directory in `<homeDir>/.gemini/config/agents.json`.
 */
export function materializeAntigravitySeatAgent(input: {
  paths: AntigravitySeatStoragePaths;
  inheritMcp: boolean;
  description?: string;
  homeDir?: string;
  fsOps?: AntigravityProjectionFsOps;
}): { agentName: string; agentFilePath: string; manifestPath: string } {
  const fsOps = input.fsOps ?? defaultAntigravityProjectionFsOps();
  const hooksPaths = fsOps.exists(input.paths.hooksPath) ? [input.paths.hooksPath] : [];
  const rulesPaths = listAntigravityGuidanceFiles(input.paths.guidancePath, fsOps);
  const skillsPaths = listAntigravitySkillDirs(input.paths.skillsDir, fsOps);

  const markdown = renderAntigravityAgentMarkdown({
    agentName: input.paths.agentName,
    description: input.description,
    inheritMcp: input.inheritMcp,
    hooksPaths,
    rulesPaths,
    skillsPaths,
  });

  if (!isPathContainedWithoutSymlinks(input.paths.agentsDir, input.paths.agentFilePath, "file")) {
    throw new Error(`${input.paths.agentFilePath} is not inside Antigravity agents directory (a link on the way); not written`);
  }
  fsOps.mkdirp(input.paths.agentsDir);
  if (DEFAULT_DISK_FS_OPS.has(fsOps)) {
    const tmp = `${input.paths.agentFilePath}.openrig-${process.pid}-${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, markdown, { encoding: "utf-8", flag: "wx" });
    try {
      let exists = false;
      try { fs.lstatSync(input.paths.agentFilePath); exists = true; } catch { exists = false; }
      if (exists) fs.renameSync(tmp, input.paths.agentFilePath);
      else fs.linkSync(tmp, input.paths.agentFilePath);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  } else {
    fsOps.writeFile(input.paths.agentFilePath, markdown);
  }

  const registration = registerAntigravityAgentsDir({
    agentsDir: input.paths.agentsDir,
    homeDir: input.homeDir,
  });

  return {
    agentName: input.paths.agentName,
    agentFilePath: input.paths.agentFilePath,
    manifestPath: registration.manifestPath,
  };
}

function copyResourceTree(
  fsOps: AntigravityProjectionFsOps,
  source: string,
  targetDir: string,
  containment: { seatRoot: string; skillsRoot: string; seatSkillsRefused?: string },
): void {
  let files: string[] = [];
  if (fsOps.listFiles) {
    try {
      files = fsOps.listFiles(source);
    } catch {
      files = [];
    }
  }
  const useDiskBytes = DEFAULT_DISK_FS_OPS.has(fsOps);
  if (files.length === 0) {
    const dest = nodePath.join(targetDir, nodePath.basename(source));
    assertAntigravitySeatFileSafe(containment.seatRoot, dest, {
      skillsRoot: containment.skillsRoot,
      seatSkillsRefused: containment.seatSkillsRefused,
    });
    if (useDiskBytes) {
      const mode = fs.statSync(source).mode & 0o777;
      writeSafeAntigravitySeatFile(containment.seatRoot, dest, fs.readFileSync(source), fsOps, {
        skillsRoot: containment.skillsRoot,
        seatSkillsRefused: containment.seatSkillsRefused,
        mode,
      });
    } else {
      fsOps.mkdirp(targetDir);
      if (fsOps.copyFile) fsOps.copyFile(source, dest);
      else fsOps.writeFile(dest, fsOps.readFile(source));
    }
    return;
  }
  for (const rel of files) {
    if (isGitMetadataPath(rel)) continue;
    const srcFile = nodePath.join(source, rel);
    const destFile = nodePath.join(targetDir, rel);
    assertAntigravitySeatFileSafe(containment.seatRoot, destFile, {
      skillsRoot: containment.skillsRoot,
      seatSkillsRefused: containment.seatSkillsRefused,
    });
    if (useDiskBytes) {
      const mode = fs.statSync(srcFile).mode & 0o777;
      writeSafeAntigravitySeatFile(containment.seatRoot, destFile, fs.readFileSync(srcFile), fsOps, {
        skillsRoot: containment.skillsRoot,
        seatSkillsRefused: containment.seatSkillsRefused,
        mode,
      });
    } else {
      fsOps.mkdirp(nodePath.dirname(destFile));
      if (fsOps.copyFile) fsOps.copyFile(srcFile, destFile);
      else fsOps.writeFile(destFile, fsOps.readFile(srcFile));
    }
  }
}

function projectPortablePluginSkills(
  entry: ProjectionEntry,
  plan: ProjectionPlan,
  skillsDir: string,
  fsOps: AntigravityProjectionFsOps,
  containment: { seatRoot: string; skillsRoot: string; seatSkillsRefused?: string },
  warnings: string[],
): boolean {
  if (entry.pluginType && entry.pluginType !== "auto") return false;
  const pluginSkillsRoot = nodePath.join(entry.absolutePath, "skills");
  if (!fsOps.exists(pluginSkillsRoot)) return false;

  const directSkillIds = new Set(
    plan.entries.filter((other) => other.category === "skill").map((other) => other.effectiveId),
  );

  let skillIds: string[] = [];
  if (fsOps.listFiles) {
    try {
      skillIds = [...new Set(fsOps.listFiles(pluginSkillsRoot).map((f) => f.split(/[\\/]/)[0]!).filter(Boolean))].sort();
    } catch {
      skillIds = [];
    }
  } else {
    try {
      skillIds = fs.readdirSync(pluginSkillsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    } catch {
      skillIds = [];
    }
  }

  let copied = false;
  for (const id of skillIds) {
    if (directSkillIds.has(id)) continue;
    const sourceSkillDir = nodePath.join(pluginSkillsRoot, id);
    if (!fsOps.exists(nodePath.join(sourceSkillDir, "SKILL.md"))) continue;
    const destSkillDir = nodePath.join(skillsDir, id);
    // Never displace an existing skill already in seat storage (operator-owned or reconciled).
    if (fsOps.exists(destSkillDir)) {
      warnings.push(`antigravity: kept existing skill ${id} (shadowed plugin skill from ${entry.effectiveId})`);
      continue;
    }
    copyResourceTree(fsOps, sourceSkillDir, destSkillDir, containment);
    copied = true;
  }
  return copied;
}

/**
 * Project resources for an Antigravity seat strictly into its isolated per-seat storage
 * (`$OPENRIG_HOME/state/seats/<rig>/<logicalId>/antigravity/`), materialize per-seat
 * `hooks.json` and `--agent` definition, and register `$OPENRIG_HOME/state/antigravity-agents`
 * in `<homeDir>/.gemini/config/agents.json`. Never touches repo-root files or global hooks.
 */
export function projectAntigravitySeat(input: {
  plan: ProjectionPlan;
  binding: NodeBinding;
  paths: AntigravitySeatStoragePaths;
  inheritMcp: boolean;
  nodeExecutable?: string;
  homeDir?: string;
  fsOps: AntigravityProjectionFsOps;
}): ProjectionResult {
  const { plan, paths, fsOps } = input;
  const projected: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ effectiveId: string; error: string }> = [];
  const warnings: string[] = [];

  const containment = {
    seatRoot: paths.seatRoot,
    skillsRoot: paths.skillsDir,
    seatSkillsRefused: input.binding.seatSkillsRefused,
  };
  const reconcilerManagesPluginSkills = Boolean(input.binding.seatSkillsRoot);

  let selectedCorePluginRoot: string | undefined;

  for (const entry of plan.entries) {
    try {
      if (entry.category === "guidance") {
        if (isPerSeatRoleGuidance(entry.effectiveId, entry.absolutePath)) {
          const roleWarning = perSeatRoleSkipWarning(entry.effectiveId, paths.guidancePath);
          if (roleWarning) warnings.push(roleWarning);
          skipped.push(entry.effectiveId);
          continue;
        }
        const content = fsOps.readFile(entry.absolutePath);
        const merged = mergeAntigravityGuidanceBlock(fsOps, paths.guidancePath, entry.effectiveId, content, {
          replaceBlockIds: entry.effectiveId === "openrig-start.md" ? ["using-openrig.md"] : [],
          seatRoot: paths.seatRoot,
        });
        warnings.push(...merged.warnings);
        if (merged.ok) projected.push(entry.effectiveId);
        else skipped.push(entry.effectiveId);
        continue;
      }

      if (entry.category === "skill") {
        if (entry.classification === "operator_conflict") {
          skipped.push(entry.effectiveId);
          warnings.push(`antigravity: kept edited skill ${entry.effectiveId}`);
          continue;
        }
        copyResourceTree(fsOps, entry.absolutePath, nodePath.join(paths.skillsDir, entry.effectiveId), containment);
        projected.push(entry.effectiveId);
        continue;
      }

      if (entry.category === "plugin") {
        const hasAgyHooks = fsOps.exists(nodePath.join(entry.absolutePath, "hooks", "antigravity.json"));
        const isCorePlugin = hasAgyHooks
          || nodePath.basename(entry.absolutePath) === "openrig-core"
          || entry.effectiveId === "openrig-core"
          || entry.effectiveId.endsWith(":openrig-core");
        if (isCorePlugin) {
          selectedCorePluginRoot = entry.absolutePath;
        }
        // When seatSkillsRoot is bound, the ownership-aware skill loadout reconciler owns
        // portable plugin skills (preserving operator-owned shadowed skills).
        const copiedSkills = reconcilerManagesPluginSkills
          ? false
          : projectPortablePluginSkills(entry, plan, paths.skillsDir, fsOps, containment, warnings);
        if (isCorePlugin || copiedSkills) projected.push(entry.effectiveId);
        else skipped.push(entry.effectiveId);
        continue;
      }

      skipped.push(entry.effectiveId);
    } catch (error) {
      failed.push({ effectiveId: entry.effectiveId, error: (error as Error).message });
    }
  }

  if (failed.length === 0) {
    try {
      materializeAntigravityHooksJson({
        targetHooksPath: paths.hooksPath,
        pluginRoot: selectedCorePluginRoot,
        nodeExecutable: input.nodeExecutable,
        fsOps,
      });
      materializeAntigravitySeatAgent({
        paths,
        inheritMcp: input.inheritMcp,
        homeDir: input.homeDir,
        fsOps,
      });
    } catch (error) {
      failed.push({ effectiveId: paths.agentName, error: (error as Error).message });
    }
  }

  return {
    projected,
    skipped,
    failed,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
