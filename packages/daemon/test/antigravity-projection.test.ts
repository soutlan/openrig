import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  ANTIGRAVITY_BANNED_TOOLS,
  ANTIGRAVITY_CORE_TOOLS,
  ANTIGRAVITY_RULE_MAX_BYTES,
  antigravityAgentName,
  assertValidAntigravityHooksManifest,
  defaultAntigravityProjectionFsOps,
  listAntigravityGuidanceFiles,
  materializeAntigravityHooksJson,
  mergeAntigravityGuidanceBlock,
  projectAntigravitySeat,
  registerAntigravityAgentsDir,
  renderAntigravityAgentMarkdown,
  resolveAntigravitySeatStoragePaths,
  validateGoRegexMatcher,
} from "../src/adapters/antigravity-projection.js";
import {
  ANTIGRAVITY_RUNTIME,
  ANTIGRAVITY_STATUSLINE_SOURCE,
  AntigravitySeatLauncher,
} from "../src/adapters/antigravity-launch.js";
import { AntigravityRuntimeAdapter } from "../src/adapters/antigravity-runtime-adapter.js";
import { persistAntigravitySpecPermissions } from "../src/domain/antigravity-permissions.js";
import { resolveNodeConfig } from "../src/domain/profile-resolver.js";
import { resolveSeat, inspectSeatSkills, applySeatSkills } from "../src/domain/seat-skill-apply.js";
import { seatSkillLocation, seatSkillPaths, seatSkillPathsForNode } from "../src/domain/seat-skill-storage.js";
import { reconcileSkillLoadout } from "../src/domain/skill-catalog.js";
import { discoverSkillsForRuntime } from "../src/domain/skill-discovery.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { createFullTestDb } from "./helpers/test-app.js";

const VALID_UUID = "e4332501-c5d6-44eb-a9f9-a131d0a4ab8a";
const OPENRIG_CORE_DIR = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core");

function createFsOps() {
  return {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => fs.writeFileSync(p, c, "utf-8"),
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
    copyFile: (src: string, dest: string) => fs.copyFileSync(src, dest),
    listFiles: (dir: string) =>
      fs.readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => !e.isDirectory())
        .map((e) => path.relative(dir, path.join(e.parentPath, e.name))),
    removeFile: (p: string) => {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    },
    realpath: (p: string) => fs.realpathSync(p),
  };
}

function parseFrontmatter(markdown: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(markdown);
  if (!match) throw new Error("Missing YAML frontmatter");
  return { frontmatter: parseYaml(match[1]!) as Record<string, unknown>, body: match[2]! };
}

function createMockTmux(overrides: Partial<TmuxAdapter> = {}): TmuxAdapter {
  return {
    hasSession: vi.fn(async () => true),
    getPanePid: vi.fn(async () => 4000),
    getPaneCommand: vi.fn(async () => "agy"),
    sendShellCommand: vi.fn(async () => ({ ok: true as const })),
    capturePaneContent: vi.fn(async () => "agy tui"),
    sendText: vi.fn(async () => ({ ok: true as const })),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  } as unknown as TmuxAdapter;
}

describe("Antigravity per-seat --agent projection, guidance, hooks, and Shared-CWD isolation", () => {
  let tmpDir: string;
  let homeDir: string;
  let openrigHome: string;
  let sharedRepo: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-projection-test-"));
    homeDir = path.join(tmpDir, "home");
    openrigHome = path.join(tmpDir, "openrig-home");
    sharedRepo = path.join(tmpDir, "shared-repo");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(openrigHome, { recursive: true });
    fs.mkdirSync(sharedRepo, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("generates --agent frontmatter with mainAgent:true, subagent:false, exact 15 core tools, zero banned tools, inheritMcp toggle, and absolute paths", () => {
    expect(ANTIGRAVITY_CORE_TOOLS).toHaveLength(15);
    for (const banned of ANTIGRAVITY_BANNED_TOOLS) {
      expect(ANTIGRAVITY_CORE_TOOLS).not.toContain(banned);
    }

    const expectedLeadAgent = antigravityAgentName({ rig: "demo-rig", seat: "core.lead" });
    const md = renderAntigravityAgentMarkdown({
      agentName: expectedLeadAgent,
      inheritMcp: true,
      hooksPaths: [path.join(openrigHome, "state/seats/rig1/core.lead/antigravity/hooks.json")],
      rulesPaths: [path.join(openrigHome, "state/seats/rig1/core.lead/antigravity/guidance.md")],
      skillsPaths: [path.join(openrigHome, "state/seats/rig1/core.lead/antigravity/skills/review")],
    });
    const { frontmatter } = parseFrontmatter(md);
    expect(frontmatter.name).toBe(expectedLeadAgent);
    expect(frontmatter.name).toMatch(/^openrig-demo-rig-core-lead-[0-9a-f]{8}$/);
    expect(frontmatter.mainAgent).toBe(true);
    expect(frontmatter.subagent).toBe(false);
    expect(frontmatter.inheritMcp).toBe(true);
    expect(frontmatter.tools).toEqual([...ANTIGRAVITY_CORE_TOOLS]);
    for (const banned of ANTIGRAVITY_BANNED_TOOLS) {
      expect(frontmatter.tools).not.toContain(banned);
    }
    expect((frontmatter.hooks as string[]).every((p) => path.isAbsolute(p))).toBe(true);
    expect((frontmatter.rules as string[]).every((p) => path.isAbsolute(p))).toBe(true);
    expect((frontmatter.skills as string[]).every((p) => path.isAbsolute(p))).toBe(true);

    // inheritMcp: false when antigravity_mcp: "none"
    const noMcpMd = renderAntigravityAgentMarkdown({
      agentName: "openrig-demo-rig-builder",
      inheritMcp: false,
    });
    expect(parseFrontmatter(noMcpMd).frontmatter.inheritMcp).toBe(false);

    // Explicitly rejects banned tools if ever passed.
    for (const banned of ANTIGRAVITY_BANNED_TOOLS) {
      expect(() =>
        renderAntigravityAgentMarkdown({
          agentName: "openrig-demo-rig-bad",
          inheritMcp: true,
          tools: [...ANTIGRAVITY_CORE_TOOLS, banned],
        }),
      ).toThrow(banned);
    }
  });

  it("chunks >20 KB guidance into trigger:always_on rule files and stays idempotent across repeated deliveries", () => {
    const fsOps = createFsOps();
    const guidancePath = path.join(openrigHome, "state/seats/rig1/core.lead/antigravity/guidance.md");

    // 26 KB single block (>20 KB threshold, >24 KB agy limit if unchunked)
    const para = `${"Policy line with concrete operational guidance for the seat. ".repeat(16)}\n\n`;
    const bigBlock = para.repeat(30);
    expect(Buffer.byteLength(bigBlock, "utf-8")).toBeGreaterThan(24 * 1024);

    const first = mergeAntigravityGuidanceBlock(fsOps, guidancePath, "standing-rules.md", bigBlock);
    expect(first.ok).toBe(true);
    expect(first.files.length).toBeGreaterThanOrEqual(2);
    for (const file of first.files) {
      const content = fs.readFileSync(file, "utf-8");
      expect(content.startsWith("---\ntrigger: always_on\n---\n")).toBe(true);
      expect(Buffer.byteLength(content, "utf-8")).toBeLessThanOrEqual(ANTIGRAVITY_RULE_MAX_BYTES);
    }

    const firstSnapshots = first.files.map((f) => fs.readFileSync(f, "utf-8"));

    // Repeating delivery of the exact same block must not duplicate content or grow chunk count.
    const second = mergeAntigravityGuidanceBlock(fsOps, guidancePath, "standing-rules.md", bigBlock);
    expect(second.ok).toBe(true);
    expect(second.files).toEqual(first.files);
    expect(second.files.map((f) => fs.readFileSync(f, "utf-8"))).toEqual(firstSnapshots);

    // Updating the block to small text shrinks back to 1 file and removes stale chunk files.
    const shrunk = mergeAntigravityGuidanceBlock(fsOps, guidancePath, "standing-rules.md", "Concise updated rule.");
    expect(shrunk.ok).toBe(true);
    expect(shrunk.files).toEqual([path.resolve(guidancePath)]);
    expect(listAntigravityGuidanceFiles(guidancePath, fsOps)).toEqual([path.resolve(guidancePath)]);
    expect(fs.existsSync(path.join(path.dirname(guidancePath), "guidance-2.md"))).toBe(false);
    expect(fs.readFileSync(guidancePath, "utf-8")).toContain("Concise updated rule.");
  });

  it("idempotently and non-destructively merges $OPENRIG_HOME/state/antigravity-agents into <homeDir>/.gemini/config/agents.json", () => {
    const agentsDir = path.join(openrigHome, "state", "antigravity-agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    const configDir = path.join(homeDir, ".gemini", "config");
    const manifestPath = path.join(configDir, "agents.json");
    fs.mkdirSync(configDir, { recursive: true });

    const preExisting = {
      inherits: [{ path: "/custom/shared/agents.json" }],
      exclude: ["legacy-agent"],
      entries: [
        { path: "/custom/user-agents", include_only: ["reviewer.md"] },
      ],
    };
    fs.writeFileSync(manifestPath, `${JSON.stringify(preExisting, null, 2)}\n`, "utf-8");

    const first = registerAntigravityAgentsDir({ agentsDir, homeDir });
    expect(first.changed).toBe(true);
    expect(first.manifestPath).toBe(manifestPath);

    const parsedAfterFirst = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    expect(parsedAfterFirst.inherits).toEqual(preExisting.inherits);
    expect(parsedAfterFirst.exclude).toEqual(preExisting.exclude);
    expect(parsedAfterFirst.entries).toEqual([
      { path: "/custom/user-agents", include_only: ["reviewer.md"] },
      { path: path.resolve(agentsDir) },
    ]);

    // Second call is an idempotent no-op.
    const second = registerAntigravityAgentsDir({ agentsDir, homeDir });
    expect(second.changed).toBe(false);
    const parsedAfterSecond = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    expect(parsedAfterSecond.entries).toHaveLength(2);

    // Corrupt agents.json fails loudly without overwriting user content.
    fs.writeFileSync(manifestPath, "{ not valid json", "utf-8");
    expect(() => registerAntigravityAgentsDir({ agentsDir, homeDir })).toThrow(/not valid JSON/);
    expect(fs.readFileSync(manifestPath, "utf-8")).toBe("{ not valid json");
  });

  it("validates hooks/antigravity.json with strict Go RE2 matchers, materializes per-seat hooks.json without touching global hooks.json, and verifies refocus/activity/bridge outputs", () => {
    const fsOps = createFsOps();
    const templatePath = path.join(OPENRIG_CORE_DIR, "hooks", "antigravity.json");
    const template = JSON.parse(fs.readFileSync(templatePath, "utf-8")) as Record<string, Record<string, unknown>>;
    assertValidAntigravityHooksManifest(template);

    const coreDef = template["openrig-core"]!;
    expect(Array.isArray(coreDef.SessionStart)).toBe(true);
    expect(Array.isArray(coreDef.PreInvocation)).toBe(true);
    expect(Array.isArray(coreDef.PreToolUse)).toBe(true);
    expect(Array.isArray(coreDef.PostToolUse)).toBe(true);
    expect(Array.isArray(coreDef.Stop)).toBe(true);

    // Invalid Go RE2 matcher "*" is explicitly rejected.
    expect(validateGoRegexMatcher("*").ok).toBe(false);
    expect(validateGoRegexMatcher("^ask_question$").ok).toBe(true);
    expect(() =>
      assertValidAntigravityHooksManifest({
        bad: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "true" }] }] },
      }),
    ).toThrow(/invalid Go RE2 regex/);

    const seatHooksPath = path.join(openrigHome, "state/seats/rig1/core.lead/antigravity/hooks.json");
    materializeAntigravityHooksJson({
      targetHooksPath: seatHooksPath,
      pluginRoot: OPENRIG_CORE_DIR,
      nodeExecutable: process.execPath,
      fsOps,
    });
    expect(fs.existsSync(seatHooksPath)).toBe(true);
    expect(fs.existsSync(path.join(homeDir, ".gemini", "config", "hooks.json"))).toBe(false);

    const materializedRaw = fs.readFileSync(seatHooksPath, "utf-8");
    const materialized = JSON.parse(materializedRaw) as Record<string, Record<string, unknown>>;
    expect(materializedRaw).not.toContain("${OPENRIG_PLUGIN_ROOT}");
    const commands = JSON.stringify(materialized);
    expect(commands).toContain(path.join(OPENRIG_CORE_DIR, "hooks", "scripts", "activity-relay.cjs"));
    const stopHooks = (materialized["openrig-core"]?.Stop ?? []) as Array<{ command?: string }>;
    const preInvHooks = (materialized["openrig-core"]?.PreInvocation ?? []) as Array<{ command?: string }>;
    expect(stopHooks.some((h) => h.command?.includes('refocus.cjs" --runtime antigravity'))).toBe(true);
    expect(preInvHooks.some((h) => h.command?.includes('compaction-restore-bridge.cjs" --runtime antigravity'))).toBe(true);

    // Real subprocess check: refocus.cjs --runtime antigravity emits agy injectSteps format on invocationNum=0
    // and stays silent on invocationNum=1 (mid-tool-loop).
    const refocusScript = path.join(OPENRIG_CORE_DIR, "hooks", "scripts", "refocus.cjs");
    const refocusEnv = {
      ...process.env,
      HOME: homeDir,
      OPENRIG_HOME: openrigHome,
      OPENRIG_SESSION_NAME: "lead@demo",
      OPENRIG_REFOCUS_ENABLED: "1",
      OPENRIG_REFOCUS_NOW: "1",
    };

    const stdoutTurnStart = execFileSync(process.execPath, [refocusScript, "--runtime", "antigravity"], {
      input: JSON.stringify({
        hookEventName: "PreInvocation",
        invocationNum: 0,
        conversationId: VALID_UUID,
        lastUserInput: "Check tests",
      }),
      env: refocusEnv,
      encoding: "utf-8",
    });
    const parsedRefocus = JSON.parse(stdoutTurnStart) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
      hookSpecificOutput?: unknown;
    };
    expect(parsedRefocus.hookSpecificOutput).toBeUndefined();
    expect(parsedRefocus.injectSteps).toHaveLength(1);
    expect(typeof parsedRefocus.injectSteps?.[0]?.systemMessage?.systemMessage).toBe("string");
    expect(parsedRefocus.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("REFOCUS");

    const stdoutMidLoop = execFileSync(process.execPath, [refocusScript, "--runtime", "antigravity"], {
      input: JSON.stringify({
        hookEventName: "PreInvocation",
        invocationNum: 1,
        conversationId: VALID_UUID,
        lastUserInput: "Check tests",
      }),
      env: refocusEnv,
      encoding: "utf-8",
    });
    expect(stdoutMidLoop.trim()).toBe("");

    // Real subprocess check: compaction-restore-bridge.cjs --runtime antigravity emits agy injectSteps format.
    const bridgeScript = path.join(OPENRIG_CORE_DIR, "hooks", "scripts", "compaction-restore-bridge.cjs");
    const restoreDir = path.join(openrigHome, "compaction", "restore-pending");
    fs.mkdirSync(restoreDir, { recursive: true });
    fs.writeFileSync(
      path.join(restoreDir, "lead@demo.json"),
      JSON.stringify({
        sessionName: "lead@demo",
        sessionId: VALID_UUID,
        outputDir: path.join(openrigHome, "run", "compaction-restore", "pkt-1"),
      }),
      "utf-8",
    );
    const bridgeStdout = execFileSync(process.execPath, [bridgeScript, "--runtime", "antigravity"], {
      input: JSON.stringify({
        hookEventName: "PreInvocation",
        invocationNum: 0,
        conversationId: VALID_UUID,
      }),
      env: { ...process.env, HOME: homeDir, OPENRIG_HOME: openrigHome, OPENRIG_SESSION_NAME: "lead@demo", OPENRIG_RUNTIME: "antigravity" },
      encoding: "utf-8",
    });
    const parsedBridge = JSON.parse(bridgeStdout) as {
      injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
    };
    expect(parsedBridge.injectSteps).toHaveLength(1);
    expect(parsedBridge.injectSteps?.[0]?.systemMessage?.systemMessage).toContain("pkt-1");
  });

  it("isolates two sibling Antigravity seats on a Shared-CWD repo with zero repo-root writes, mandatory --agent, and distinct skills/guidance/hooks/MCP", async () => {
    const fsOps = createFsOps();
    const specDir = path.join(tmpDir, "spec");
    const leadGuidanceSrc = path.join(specDir, "lead-guidance.md");
    const builderGuidanceSrc = path.join(specDir, "builder-guidance.md");
    const roleSrc = path.join(specDir, "role.md");
    const leadSkillSrc = path.join(specDir, "skills", "lead-skill");
    const builderSkillSrc = path.join(specDir, "skills", "builder-skill");
    const portablePluginDir = path.join(specDir, "portable-plugin");
    const portablePluginSkillDir = path.join(portablePluginDir, "skills", "shared-plugin-skill");

    fs.mkdirSync(leadSkillSrc, { recursive: true });
    fs.mkdirSync(builderSkillSrc, { recursive: true });
    fs.mkdirSync(portablePluginSkillDir, { recursive: true });
    fs.writeFileSync(leadGuidanceSrc, "# Lead Standing Guidance\nLead owns coordination.", "utf-8");
    fs.writeFileSync(builderGuidanceSrc, "# Builder Standing Guidance\nBuilder owns implementation.", "utf-8");
    fs.writeFileSync(roleSrc, "You are the seat role delivered via send_text.", "utf-8");
    fs.writeFileSync(path.join(leadSkillSrc, "SKILL.md"), "---\nname: lead-skill\ndescription: Lead skill\n---\nLead steps.\n", "utf-8");
    fs.writeFileSync(path.join(builderSkillSrc, "SKILL.md"), "---\nname: builder-skill\ndescription: Builder skill\n---\nBuilder steps.\n", "utf-8");
    fs.writeFileSync(path.join(portablePluginSkillDir, "SKILL.md"), "---\nname: shared-plugin-skill\ndescription: Portable plugin skill\n---\nPortable steps.\n", "utf-8");

    // Persist antigravity_mcp: "none" on builder only.
    persistAntigravitySpecPermissions({ rigId: "rig-shared", logicalId: "core.builder" }, { mcp: "none" }, openrigHome);

    const seatMap = new Map([
      ["n-lead", { rigId: "rig-shared", logicalId: "core.lead", rigName: "shared-demo" }],
      ["n-builder", { rigId: "rig-shared", logicalId: "core.builder", rigName: "shared-demo" }],
    ]);

    const launchedCommands: string[] = [];
    const sentTexts: Array<{ session: string; text: string }> = [];
    const processStartedAt = "2026-12-25T10:00:00.000Z";
    const sidecarDir = path.join(openrigHome, "state", "context-usage");
    fs.mkdirSync(sidecarDir, { recursive: true });

    const tmux = createMockTmux({
      sendShellCommand: vi.fn(async (session: string, cmd: string) => {
        launchedCommands.push(cmd);
        const convId = session === "lead@shared-demo"
          ? "11111111-1111-4111-8111-111111111111"
          : "22222222-2222-4222-8222-222222222222";
        fs.writeFileSync(
          path.join(sidecarDir, `${session}.json`),
          JSON.stringify({
            source: ANTIGRAVITY_STATUSLINE_SOURCE,
            conversation_id: convId,
            session_id: convId,
            session_name: session,
            occupant_generation: `gen-${session}`,
            agent_state: "idle",
            sampled_at: "2026-12-25T10:00:01.000Z",
          }),
          "utf-8",
        );
        return { ok: true as const };
      }),
      sendText: vi.fn(async (session: string, text: string) => {
        sentTexts.push({ session, text });
        return { ok: true as const };
      }),
    });

    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps,
      stateRoot: path.join(openrigHome, "state", "antigravity"),
      openrigHome,
      homeDir,
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: (s) => path.join(sidecarDir, `${s}.json`),
      listProcesses: async () => [
        { pid: 4000, ppid: 1, pgid: 4000, tpgid: 4010, command: "zsh", executableName: "zsh", startedAt: "2026-12-25T09:59:00.000Z" },
        { pid: 4010, ppid: 4000, pgid: 4010, tpgid: 4010, command: "agy --no-server", executableName: "agy", startedAt: processStartedAt },
      ],
      pollMs: 5,
      maxWaitMs: 500,
    });

    // Direct launcher without agentName must fail closed (PR #1 P2-1).
    const missingAgent = await launcher.launch({
      sessionName: "lead@shared-demo",
      cwd: sharedRepo,
    });
    expect(missingAgent.ok).toBe(false);
    if (!missingAgent.ok) expect(missingAgent.message).toContain("--agent");

    const adapter = new AntigravityRuntimeAdapter({
      tmux,
      fsOps,
      launcher,
      openrigHome,
      homeDir,
      nodeExecutable: process.execPath,
      resolveSeatIdentity: (nodeId) => seatMap.get(nodeId) ?? null,
    });

    const leadBinding: NodeBinding = {
      id: "b-lead",
      nodeId: "n-lead",
      attachmentType: "tmux",
      tmuxSession: "lead@shared-demo",
      tmuxWindow: null,
      tmuxPane: "%1",
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "",
      cwd: sharedRepo,
      launchGeneration: "gen-lead@shared-demo",
    };
    const builderBinding: NodeBinding = {
      id: "b-builder",
      nodeId: "n-builder",
      attachmentType: "tmux",
      tmuxSession: "builder@shared-demo",
      tmuxWindow: null,
      tmuxPane: "%2",
      cmuxWorkspace: null,
      cmuxSurface: null,
      updatedAt: "",
      cwd: sharedRepo,
      launchGeneration: "gen-builder@shared-demo",
    };

    const leadPaths = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity: seatMap.get("n-lead")!,
      sessionName: leadBinding.tmuxSession,
    });
    const builderPaths = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity: seatMap.get("n-builder")!,
      sessionName: builderBinding.tmuxSession,
    });

    // guidanceFileFor routes exclusively to each seat's own guidance.md, never repo root.
    expect(adapter.guidanceFileFor(leadBinding)).toEqual({ file: leadPaths.guidancePath });
    expect(adapter.guidanceFileFor(builderBinding)).toEqual({ file: builderPaths.guidancePath });
    expect(leadPaths.guidancePath).not.toBe(builderPaths.guidancePath);

    const makePlan = (guidancePath: string, skillId: string, skillPath: string): ProjectionPlan => ({
      runtime: ANTIGRAVITY_RUNTIME,
      cwd: sharedRepo,
      entries: [
        {
          category: "guidance",
          effectiveId: "standing.md",
          sourceSpec: "demo",
          sourcePath: specDir,
          resourcePath: path.basename(guidancePath),
          absolutePath: guidancePath,
          classification: "safe_projection",
          mergeStrategy: "managed_block",
        },
        {
          category: "skill",
          effectiveId: skillId,
          sourceSpec: "demo",
          sourcePath: specDir,
          resourcePath: `skills/${skillId}`,
          absolutePath: skillPath,
          classification: "safe_projection",
        },
        {
          category: "plugin",
          effectiveId: "portable-plugin",
          sourceSpec: "demo",
          sourcePath: specDir,
          resourcePath: "portable-plugin",
          absolutePath: portablePluginDir,
          classification: "safe_projection",
          pluginType: "auto",
        },
      ],
      startup: { files: [], actions: [] },
      conflicts: [],
      noOps: [],
      diagnostics: [],
    });

    const leadProj = await adapter.project(makePlan(leadGuidanceSrc, "lead-skill", leadSkillSrc), leadBinding);
    const builderProj = await adapter.project(makePlan(builderGuidanceSrc, "builder-skill", builderSkillSrc), builderBinding);
    expect(leadProj.failed).toEqual([]);
    expect(builderProj.failed).toEqual([]);

    // Repeated guidance_merge startup delivery stays idempotent, while send_text still delivers role.md.
    const startupFiles = [
      { path: "extra.md", absolutePath: leadGuidanceSrc, ownerRoot: specDir, deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const] },
      { path: "role.md", absolutePath: roleSrc, ownerRoot: specDir, deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] },
    ];
    await adapter.deliverStartup(startupFiles, leadBinding);
    const guidanceAfterFirstDelivery = fs.readFileSync(leadPaths.guidancePath, "utf-8");
    await adapter.deliverStartup([startupFiles[0]!], leadBinding);
    expect(fs.readFileSync(leadPaths.guidancePath, "utf-8")).toBe(guidanceAfterFirstDelivery);
    expect(sentTexts).toEqual([{ session: "lead@shared-demo", text: "You are the seat role delivered via send_text." }]);

    // Launch both seats and verify mandatory --agent flag & non-colliding agent definitions.
    const leadLaunch = await adapter.launchHarness(leadBinding, { name: "lead@shared-demo" });
    const builderLaunch = await adapter.launchHarness(builderBinding, { name: "builder@shared-demo" });
    expect(leadLaunch.ok).toBe(true);
    expect(builderLaunch.ok).toBe(true);
    expect(launchedCommands[0]).toContain(`'--agent' '${leadPaths.agentName}'`);
    expect(launchedCommands[1]).toContain(`'--agent' '${builderPaths.agentName}'`);
    expect(leadPaths.agentName).not.toBe(builderPaths.agentName);

    const leadAgent = parseFrontmatter(fs.readFileSync(leadPaths.agentFilePath, "utf-8")).frontmatter;
    const builderAgent = parseFrontmatter(fs.readFileSync(builderPaths.agentFilePath, "utf-8")).frontmatter;
    expect(leadAgent.inheritMcp).toBe(true);
    expect(builderAgent.inheritMcp).toBe(false);
    expect(leadAgent.skills).toEqual([
      path.join(leadPaths.skillsDir, "lead-skill"),
      path.join(leadPaths.skillsDir, "shared-plugin-skill"),
    ]);
    expect(builderAgent.skills).toEqual([
      path.join(builderPaths.skillsDir, "builder-skill"),
      path.join(builderPaths.skillsDir, "shared-plugin-skill"),
    ]);
    expect(leadAgent.rules).toEqual([leadPaths.guidancePath]);
    expect(builderAgent.rules).toEqual([builderPaths.guidancePath]);
    expect(leadAgent.hooks).toEqual([leadPaths.hooksPath]);
    expect(builderAgent.hooks).toEqual([builderPaths.hooksPath]);

    // Zero repo-root pollution on Shared-CWD repo and zero global hooks writes.
    expect(fs.readdirSync(sharedRepo)).toEqual([]);
    expect(fs.existsSync(path.join(homeDir, ".gemini", "config", "hooks.json"))).toBe(false);
    expect(fs.existsSync(path.join(homeDir, ".gemini", "config", "agents.json"))).toBe(true);
  });

  it("wires antigravity across skill-discovery, profile-resolver (direct + portable plugin skills), seat-skill-storage, and seat-skill-apply", async () => {
    const pluginDir = path.join(tmpDir, "my-plugin");
    const pluginSkillDir = path.join(pluginDir, "skills", "portable-check");
    const userSkillDir = path.join(homeDir, ".gemini", "config", "skills", "user-agy-skill");
    fs.mkdirSync(pluginSkillDir, { recursive: true });
    fs.mkdirSync(userSkillDir, { recursive: true });
    fs.writeFileSync(path.join(pluginSkillDir, "SKILL.md"), "---\nname: portable-check\ndescription: Portable check\n---\nSteps.\n", "utf-8");
    fs.writeFileSync(path.join(userSkillDir, "SKILL.md"), "---\nname: user-agy-skill\ndescription: AGY user skill\n---\nSteps.\n", "utf-8");

    // Skill discovery sees ~/.gemini/config/skills for antigravity.
    const discovered = discoverSkillsForRuntime({
      runtime: "antigravity",
      homedir: homeDir,
      cwd: sharedRepo,
    });
    expect(discovered.skills.map((s) => s.id)).toContain("user-agy-skill");

    // Profile resolver resolves direct discovered skill + portable plugin skill for antigravity.
    const resolved = resolveNodeConfig({
      baseSpec: {
        spec: {
          name: "worker",
          version: "0.1",
          defaults: { runtime: "antigravity" },
          startup: { files: [], actions: [] },
          resources: {
            skills: [],
            guidance: [],
            subagents: [],
            plugins: [{ id: "my-plugin", source: { kind: "path", path: pluginDir }, pluginType: "auto" }],
            runtimeResources: [],
          },
          profiles: {
            default: {
              uses: {
                skills: ["user-agy-skill"],
                guidance: [],
                subagents: [],
                plugins: ["my-plugin"],
                runtimeResources: [],
              },
            },
          },
        },
        sourcePath: tmpDir,
        hash: "h1",
      },
      importedSpecs: [],
      collisions: [],
      profileName: "default",
      member: { id: "lead", agentRef: "local:worker", profile: "default", runtime: "antigravity", cwd: sharedRepo },
      pod: { id: "core", label: "Core", members: [], edges: [] },
      rig: { version: "0.2", name: "demo", pods: [], edges: [] },
      homedir: homeDir,
      skillsRoot: path.join(openrigHome, "skills"),
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.config.selectedResources.skills.map((s) => s.effectiveId)).toContain("user-agy-skill");
      expect(resolved.config.skillLoadout?.entries.map((s) => s.id)).toContain("portable-check");
    }

    // seat-skill-storage and seat-skill-apply resolve antigravity seats cleanly.
    const paths = seatSkillPaths({ rigId: "r1", logicalId: "core.lead", runtime: "antigravity" }, openrigHome);
    expect(paths.skillsRoot).toBe(path.join(openrigHome, "state", "seats", "r1", "core.lead", "antigravity", "skills"));

    const db = createFullTestDb();
    const prevOpenrigHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = openrigHome;
    try {
      const rigRepo = new RigRepository(db);
      const sessionRegistry = new SessionRegistry(db);
      const rig = rigRepo.createRig("demo");
      const node = rigRepo.addNode(rig.id, "core.lead", { runtime: "antigravity", cwd: sharedRepo });
      sessionRegistry.registerSession(node.id, "lead@demo");

      const nodePaths = seatSkillPathsForNode(db, node.id);
      expect(nodePaths?.skillsRoot).toBe(path.join(openrigHome, "state", "seats", rig.id, "core.lead", "antigravity", "skills"));

      const seatRes = resolveSeat(db, "lead@demo");
      expect(seatRes.ok).toBe(true);
      if (seatRes.ok) {
        expect(seatRes.seat.runtime).toBe("antigravity");
        const inspected = inspectSeatSkills(seatRes.seat, null, db);
        expect(inspected.seat.runtime).toBe("antigravity");
        const applied = await applySeatSkills({
          db,
          seat: seatRes.seat,
          occupant: null,
          catalogRoot: path.join(openrigHome, "skills"),
        });
        expect(applied.disk.ok).toBe(true);
        expect(applied.delivery.state).toBe("not-sent");
      }
    } finally {
      if (prevOpenrigHome === undefined) delete process.env.OPENRIG_HOME;
      else process.env.OPENRIG_HOME = prevOpenrigHome;
      db.close();
    }
  });

  it("assigns collision-resistant --agent names to distinct seats whose normalized slugs match", () => {
    const singleDash = antigravityAgentName({ rigId: "r1", rig: "demo", seat: "core.data-api" });
    const doubleDash = antigravityAgentName({ rigId: "r1", rig: "demo", seat: "core.data--api" });
    expect(singleDash).not.toBe(doubleDash);

    const crossA = antigravityAgentName({ rig: "demo", seat: "core-lead" });
    const crossB = antigravityAgentName({ rig: "demo-core", seat: "lead" });
    expect(crossA).not.toBe(crossB);

    const p1 = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity: { rigId: "r1", rigName: "demo", logicalId: "core.data-api" },
      sessionName: "data-api@demo",
    });
    const p2 = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity: { rigId: "r1", rigName: "demo", logicalId: "core.data--api" },
      sessionName: "data--api@demo",
    });
    expect(p1.agentFilePath).not.toBe(p2.agentFilePath);
  });

  it("refuses symlink escapes outside seat storage for guidance, skills, and startup delivery", async () => {
    const repoAgents = path.join(sharedRepo, "AGENTS.md");
    fs.writeFileSync(repoAgents, "# Original repo AGENTS.md\n", "utf-8");

    const paths = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity: { rigId: "r1", rigName: "demo", logicalId: "core.lead" },
      sessionName: "lead@demo",
    });
    fs.mkdirSync(paths.skillsDir, { recursive: true });

    // Symlink guidance.md -> repo AGENTS.md
    fs.symlinkSync(repoAgents, paths.guidancePath);
    const srcGuidance = path.join(tmpDir, "src-guidance.md");
    fs.writeFileSync(srcGuidance, "Should never escape to repo AGENTS.md\n", "utf-8");

    const plan: ProjectionPlan = {
      runtime: "antigravity",
      cwd: sharedRepo,
      entries: [
        { effectiveId: "lead.md", category: "guidance", absolutePath: srcGuidance, classification: "safe_projection", sourceHash: "h1" },
      ],
      startup: { files: [], actions: [] },
      conflicts: [],
      noOps: [],
      diagnostics: [],
    };
    const binding: NodeBinding = {
      id: "b1", nodeId: "n1", attachmentType: "tmux", tmuxSession: "lead@demo",
      tmuxWindow: null, tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null,
      updatedAt: "", cwd: sharedRepo, seatSkillsRoot: paths.skillsDir,
    };

    const proj = projectAntigravitySeat({
      plan,
      binding,
      paths,
      inheritMcp: true,
      homeDir,
      fsOps: defaultAntigravityProjectionFsOps(),
    });
    expect(proj.failed).toHaveLength(1);
    expect(proj.failed[0]?.error).toContain("not inside this seat's storage");
    expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Original repo AGENTS.md\n");

    // Symlink skill directory -> external folder outside seat storage must also fail closed.
    const externalDir = path.join(sharedRepo, "outside-skill");
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, "SKILL.md"), "# Operator file\n", "utf-8");
    fs.symlinkSync(externalDir, path.join(paths.skillsDir, "escaped-skill"));

    const srcSkillDir = path.join(tmpDir, "src-escaped-skill");
    fs.mkdirSync(srcSkillDir, { recursive: true });
    fs.writeFileSync(path.join(srcSkillDir, "SKILL.md"), "# Overwrite attempt\n", "utf-8");

    const skillProj = projectAntigravitySeat({
      plan: {
        runtime: "antigravity",
        cwd: sharedRepo,
        entries: [
          { effectiveId: "escaped-skill", category: "skill", absolutePath: srcSkillDir, classification: "safe_projection", sourceHash: "h2" },
        ],
        startup: { files: [], actions: [] },
        conflicts: [],
        noOps: [],
        diagnostics: [],
      },
      binding,
      paths,
      inheritMcp: true,
      homeDir,
      fsOps: defaultAntigravityProjectionFsOps(),
    });
    expect(skillProj.failed).toHaveLength(1);
    expect(fs.readFileSync(path.join(externalDir, "SKILL.md"), "utf-8")).toBe("# Operator file\n");

    // Startup delivery (skill_install & guidance_merge) also refuses symlink escapes.
    const tmux = {
      hasSession: vi.fn(async () => true),
      getPanePid: vi.fn(async () => 4000),
      getPaneCommand: vi.fn(async () => "agy"),
      sendShellCommand: vi.fn(async () => ({ ok: true as const })),
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      capturePaneContent: vi.fn(async () => ""),
    } as unknown as TmuxAdapter;
    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      stateRoot: path.join(openrigHome, "state", "antigravity"),
      openrigHome,
      homeDir,
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => path.join(tmpDir, "sidecar.json"),
    });
    const adapter = new AntigravityRuntimeAdapter({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      launcher,
      openrigHome,
      homeDir,
      resolveSeatIdentity: () => ({ rigId: "r1", rigName: "demo", logicalId: "core.lead" }),
    });
    const delivery = await adapter.deliverStartup(
      [
        { path: "extra.md", absolutePath: srcGuidance, ownerRoot: tmpDir, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
      ],
      binding,
    );
    expect(delivery.failed).toHaveLength(1);
    expect(fs.readFileSync(repoAgents, "utf-8")).toBe("# Original repo AGENTS.md\n");
  });

  it("preserves operator-owned shadowed plugin skills, resolves skillTargetPath to per-seat storage, refuses folder-mode loadout, and enumerates >100 guidance chunks", () => {
    // 1. Folder-mode reconcileSkillLoadout without location refuses Antigravity writes.
    const folderRefusal = reconcileSkillLoadout({
      loadout: { catalogRoot: tmpDir, catalogRevision: null, entries: [] },
      runtime: "antigravity",
      cwd: sharedRepo,
      apply: true,
    });
    expect(folderRefusal.ok).toBe(false);
    expect(folderRefusal.errors[0]?.code).toBe("antigravity_seat_location_required");
    expect(fs.existsSync(path.join(sharedRepo, ".agents", "skills"))).toBe(false);

    // 2. Reconciler marks operator-owned skill as shadowed and subsequent plugin projection does NOT overwrite it.
    const seatIdentity = { rigId: "r1", rigName: "demo", logicalId: "core.lead" };
    const paths = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity,
      sessionName: "lead@demo",
    });
    const operatorSkillDir = path.join(paths.skillsDir, "shared-tool");
    fs.mkdirSync(operatorSkillDir, { recursive: true });
    fs.writeFileSync(path.join(operatorSkillDir, "SKILL.md"), "# Operator-owned skill bytes\n", "utf-8");

    const pluginDir = path.join(tmpDir, "portable-plugin");
    const pluginSkillDir = path.join(pluginDir, "skills", "shared-tool");
    fs.mkdirSync(pluginSkillDir, { recursive: true });
    fs.writeFileSync(path.join(pluginSkillDir, "SKILL.md"), "# Plugin skill bytes\n", "utf-8");

    const seatStorage = seatSkillPaths({ rigId: "r1", logicalId: "core.lead", runtime: "antigravity" }, openrigHome);
    const rec = reconcileSkillLoadout({
      loadout: {
        catalogRoot: tmpDir,
        catalogRevision: null,
        entries: [
          {
            id: "shared-tool",
            sourceRoot: pluginDir,
            sourceDir: pluginSkillDir,
            revision: "plugin:portable-plugin@1",
            digest: "a".repeat(64),
            files: { "SKILL.md": "a".repeat(64) },
            selectedBy: ["topology"],
            pluginId: "portable-plugin",
          },
        ],
      },
      runtime: "antigravity",
      cwd: sharedRepo,
      apply: true,
      location: seatSkillLocation(seatStorage, "antigravity"),
    });
    expect(rec.ok).toBe(true);
    expect(rec.receipts[0]?.status).toBe("shadowed");

    const binding: NodeBinding = {
      id: "b1", nodeId: "n1", attachmentType: "tmux", tmuxSession: "lead@demo",
      tmuxWindow: null, tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null,
      updatedAt: "", cwd: sharedRepo, seatSkillsRoot: paths.skillsDir,
    };
    projectAntigravitySeat({
      plan: {
        runtime: "antigravity",
        cwd: sharedRepo,
        entries: [
          { effectiveId: "portable-plugin", category: "plugin", absolutePath: pluginDir, classification: "safe_projection", sourceHash: "hp", pluginType: "auto" },
        ],
        startup: { files: [], actions: [] },
        conflicts: [],
        noOps: [],
        diagnostics: [],
      },
      binding,
      paths,
      inheritMcp: true,
      homeDir,
      fsOps: defaultAntigravityProjectionFsOps(),
    });
    expect(fs.readFileSync(path.join(operatorSkillDir, "SKILL.md"), "utf-8")).toBe("# Operator-owned skill bytes\n");

    // Even without seatSkillsRoot (standalone mode), plugin projection must not overwrite existing skill.
    projectAntigravitySeat({
      plan: {
        runtime: "antigravity",
        cwd: sharedRepo,
        entries: [
          { effectiveId: "portable-plugin", category: "plugin", absolutePath: pluginDir, classification: "safe_projection", sourceHash: "hp", pluginType: "auto" },
        ],
        startup: { files: [], actions: [] },
        conflicts: [],
        noOps: [],
        diagnostics: [],
      },
      binding: { ...binding, seatSkillsRoot: undefined },
      paths,
      inheritMcp: true,
      homeDir,
      fsOps: defaultAntigravityProjectionFsOps(),
    });
    expect(fs.readFileSync(path.join(operatorSkillDir, "SKILL.md"), "utf-8")).toBe("# Operator-owned skill bytes\n");

    // 3. skillTargetPath resolves against the actual per-seat storage path when resolveSeatIdentityBySession is wired.
    const tmux = {} as TmuxAdapter;
    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      stateRoot: path.join(openrigHome, "state", "antigravity"),
      openrigHome,
      homeDir,
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => path.join(tmpDir, "sidecar.json"),
    });
    const adapter = new AntigravityRuntimeAdapter({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      launcher,
      openrigHome,
      homeDir,
      resolveSeatIdentity: () => seatIdentity,
      resolveSeatIdentityBySession: (s) => (s === "lead@demo" ? seatIdentity : null),
    });
    expect(adapter.skillTargetPath("lead@demo", "shared-tool")).toBe(
      path.join(paths.skillsDir, "shared-tool", "SKILL.md"),
    );

    // 4. >100 guidance chunks are enumerated without truncation and cleaned up cleanly on shrink.
    const chunkedPath = path.join(openrigHome, "state", "seats", "r1", "core.chunked", "antigravity", "guidance.md");
    const manyParagraphs = Array.from({ length: 105 }, (_, i) => `Paragraph ${i + 1}: ${"x".repeat(220)}`).join("\n\n");
    const big = mergeAntigravityGuidanceBlock(defaultAntigravityProjectionFsOps(), chunkedPath, "big.md", manyParagraphs, { maxBytes: 320 });
    expect(big.ok).toBe(true);
    expect(big.files.length).toBeGreaterThan(100);
    expect(listAntigravityGuidanceFiles(chunkedPath)).toEqual(big.files);

    const shrunk = mergeAntigravityGuidanceBlock(defaultAntigravityProjectionFsOps(), chunkedPath, "big.md", "Short guidance.", { maxBytes: 320 });
    expect(shrunk.ok).toBe(true);
    expect(shrunk.files).toHaveLength(1);
    expect(listAntigravityGuidanceFiles(chunkedPath)).toHaveLength(1);
  });

  it("refuses symlinked settings.json on launch and preserves executable bits when projecting skill helper scripts", async () => {
    const seatIdentity = { rigId: "r1", rigName: "demo", logicalId: "core.exec" };
    const paths = resolveAntigravitySeatStoragePaths({
      openrigHome,
      seatIdentity,
      sessionName: "exec@demo",
    });

    // 1. Project a skill containing an executable helper script (0755) and confirm mode bits survive.
    const srcSkill = path.join(tmpDir, "exec-skill");
    fs.mkdirSync(path.join(srcSkill, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(srcSkill, "SKILL.md"), "---\nname: exec-skill\ndescription: Exec test\n---\n", "utf-8");
    const srcScript = path.join(srcSkill, "scripts", "run.sh");
    fs.writeFileSync(srcScript, "#!/bin/sh\necho ok\n", "utf-8");
    fs.chmodSync(srcScript, 0o755);

    const proj = projectAntigravitySeat({
      plan: {
        runtime: "antigravity",
        cwd: sharedRepo,
        entries: [
          { effectiveId: "exec-skill", category: "skill", absolutePath: srcSkill, classification: "safe_projection", sourceHash: "he" },
        ],
        startup: { files: [], actions: [] },
        conflicts: [],
        noOps: [],
        diagnostics: [],
      },
      binding: {
        id: "b1", nodeId: "n1", attachmentType: "tmux", tmuxSession: "exec@demo",
        tmuxWindow: null, tmuxPane: "%1", cmuxWorkspace: null, cmuxSurface: null,
        updatedAt: "", cwd: sharedRepo, seatSkillsRoot: paths.skillsDir,
      },
      paths,
      inheritMcp: true,
      homeDir,
      fsOps: defaultAntigravityProjectionFsOps(),
    });
    expect(proj.failed).toEqual([]);
    const projectedScript = path.join(paths.skillsDir, "exec-skill", "scripts", "run.sh");
    expect(fs.statSync(projectedScript).mode & 0o111).not.toBe(0);
    expect(fs.statSync(projectedScript).mode & 0o777).toBe(0o755);

    // 2. Symlinked settings.json pointing outside seat storage refuses launch and leaves external sentinel untouched.
    const sentinel = path.join(sharedRepo, "sentinel.json");
    fs.writeFileSync(sentinel, '{"sentinel":true}\n', "utf-8");
    fs.rmSync(paths.settingsPath, { force: true });
    fs.symlinkSync(sentinel, paths.settingsPath);

    const sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    const tmux = {
      hasSession: vi.fn(async () => true),
      getPanePid: vi.fn(async () => 4000),
      getPaneCommand: vi.fn(async () => "zsh"),
      sendShellCommand,
      capturePaneContent: vi.fn(async () => ""),
    } as unknown as TmuxAdapter;
    const launcher = new AntigravitySeatLauncher({
      tmux,
      fsOps: defaultAntigravityProjectionFsOps(),
      stateRoot: path.join(openrigHome, "state", "antigravity"),
      openrigHome,
      homeDir,
      collectorScriptPath: "/opt/collector.cjs",
      contextSidecarPath: () => path.join(tmpDir, "sidecar.json"),
    });
    const launchRes = await launcher.launch({
      sessionName: "exec@demo",
      cwd: sharedRepo,
      seatRoot: paths.seatRoot,
      agentName: paths.agentName,
    });
    expect(launchRes).toMatchObject({ ok: false, reason: "send_failed" });
    expect(sendShellCommand).not.toHaveBeenCalled();
    expect(fs.readFileSync(sentinel, "utf-8")).toBe('{"sentinel":true}\n');
  });
});
