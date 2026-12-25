import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const COLLECTOR_PATH = path.resolve(import.meta.dirname, "../assets/antigravity-statusline-context.cjs");
const CONV_ID = "e4332501-c5d6-44eb-a9f9-a131d0a4ab8a";

function runCollector(
  args: string[],
  input: string,
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ status: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COLLECTOR_PATH, ...args], {
      env: {
        ...process.env,
        OPENRIG_SESSION_NAME: "lead@demo",
        OPENRIG_NODE_ID: "node-1",
        OPENRIG_OCCUPANT_GENERATION: "gen-1",
        ...envOverrides,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status, stdout, stderr, elapsedMs: performance.now() - started });
    });
    child.stdin.end(input, "utf8");
  });
}

describe("antigravity-statusline-context.cjs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-statusline-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("writes atomic sidecar with source=antigravity_statusline, translates transcript.jsonl -> transcript_full.jsonl, and stamps model/effort/cli_version/quota", async () => {
    const outPath = path.join(tmpDir, "lead@demo.json");
    const payload = {
      conversation_id: CONV_ID,
      session_id: CONV_ID,
      transcript_path: `/tmp/home/.gemini/antigravity-cli/brain/${CONV_ID}/.system_generated/logs/transcript.jsonl`,
      version: "1.6.4",
      agent_state: "idle",
      tool_confirmation_pending: false,
      model: { id: "gemini-4-neon-high", display_name: "Gemini 4 Neon (High)", effort: "high" },
      context_window: {
        total_input_tokens: 36220,
        total_output_tokens: 399,
        context_window_size: 1048576,
        used_percentage: 7.07421875,
        remaining_percentage: 92.92578125,
        current_usage: { input_tokens: 5278, output_tokens: 24, cache_read_input_tokens: 31246 },
      },
      quota: {
        "gemini-5h": { remaining_fraction: 0.85 },
        "gemini-weekly": { remaining_fraction: 0.6 },
      },
    };

    const run = await runCollector([outPath], JSON.stringify(payload));
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");

    const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
    expect(written).toMatchObject({
      source: "antigravity_statusline",
      session_id: CONV_ID,
      conversation_id: CONV_ID,
      session_name: "lead@demo",
      occupant_generation: "gen-1",
      transcript_path: `/tmp/home/.gemini/antigravity-cli/brain/${CONV_ID}/.system_generated/logs/transcript_full.jsonl`,
      cli_version: "1.6.4",
      agent_state: "idle",
      tool_confirmation_pending: false,
      model: { id: "gemini-4-neon-high", effort: "high", display_name: "Gemini 4 Neon (High)" },
      quota: { "gemini-5h": { remaining_fraction: 0.85 }, "gemini-weekly": { remaining_fraction: 0.6 } },
    });
    expect(written.context_window.used_percentage).toBe(7.07421875);
    expect(Number.isFinite(Date.parse(written.sampled_at))).toBe(true);
  });

  it("suppresses pre-UUID placeholder transcript_path before conversation allocation", async () => {
    const outPath = path.join(tmpDir, "pre-uuid.json");
    const run = await runCollector([outPath], JSON.stringify({
      conversation_id: "",
      transcript_path: "/tmp/home/.gemini/antigravity-cli/brain/.system_generated/logs/transcript.jsonl",
      agent_state: "initializing",
    }));
    expect(run.status).toBe(0);
    const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
    expect(written.conversation_id).toBeNull();
    expect(written.transcript_path).toBeNull();
    expect(written.agent_state).toBe("initializing");
  });

  it("relays tool_confirmation_pending transitions (PermissionPromptConfirmed / PermissionPromptCleared) only on edges", async () => {
    const received: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        received.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const outPath = path.join(tmpDir, "edges.json");
    const env = {
      OPENRIG_URL: baseUrl,
      OPENRIG_ACTIVITY_HOOK_TOKEN: "test-hook-token",
    };

    try {
      const base = {
        conversation_id: CONV_ID,
        transcript_path: `/tmp/brain/${CONV_ID}/.system_generated/logs/transcript.jsonl`,
        agent_state: "tool_use",
      };

      // Initial false -> no transition relay.
      expect((await runCollector([outPath], JSON.stringify({ ...base, tool_confirmation_pending: false }), env)).status).toBe(0);
      expect(received).toHaveLength(0);

      // false -> true fires PermissionPromptConfirmed.
      expect((await runCollector([outPath], JSON.stringify({ ...base, tool_confirmation_pending: true }), env)).status).toBe(0);
      expect(received).toHaveLength(1);
      expect(received[0]?.auth).toBe("Bearer test-hook-token");
      expect(received[0]?.body).toMatchObject({
        sessionName: "lead@demo",
        nodeId: "node-1",
        runtime: "antigravity",
        generation: "gen-1",
        hookEvent: "PermissionPromptConfirmed",
        subtype: "tool_confirmation",
        sessionId: CONV_ID,
        transcriptPathPresent: true,
        transcriptPath: `/tmp/brain/${CONV_ID}/.system_generated/logs/transcript_full.jsonl`,
      });

      // Steady true -> true does NOT re-relay.
      expect((await runCollector([outPath], JSON.stringify({ ...base, tool_confirmation_pending: true }), env)).status).toBe(0);
      expect(received).toHaveLength(1);

      // true -> false fires PermissionPromptCleared.
      expect((await runCollector([outPath], JSON.stringify({ ...base, agent_state: "idle", tool_confirmation_pending: false }), env)).status).toBe(0);
      expect(received).toHaveLength(2);
      expect(received[1]?.body).toMatchObject({
        hookEvent: "PermissionPromptCleared",
        subtype: "tool_confirmation",
        runtime: "antigravity",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("always exits 0 on malformed JSON, missing args, unwritable path, or hung relay endpoint", async () => {
    expect((await runCollector([], "not json")).status).toBe(0);
    expect((await runCollector([path.join(tmpDir, "bad.json")], "{broken-json")).status).toBe(0);

    // Unwritable path: point output target at an existing directory with a .json name.
    const dirAsFile = path.join(tmpDir, "directory.json");
    fs.mkdirSync(dirAsFile);
    expect((await runCollector([dirAsFile], JSON.stringify({ conversation_id: CONV_ID, agent_state: "idle" }))).status).toBe(0);

    // Hung relay server that never responds: collector still exits 0 quickly without hanging.
    const sockets = new Set<import("node:net").Socket>();
    const blackhole = http.createServer((_req, _res) => { /* intentionally never reply */ });
    blackhole.on("connection", (sock) => {
      sockets.add(sock);
      sock.on("close", () => sockets.delete(sock));
    });
    await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", () => resolve()));
    const address = blackhole.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const outPath = path.join(tmpDir, "hung.json");
      const run = await runCollector([outPath], JSON.stringify({
        conversation_id: CONV_ID,
        agent_state: "tool_use",
        tool_confirmation_pending: true,
      }), {
        OPENRIG_URL: `http://127.0.0.1:${port}`,
        OPENRIG_ACTIVITY_HOOK_TOKEN: "tok",
        OPENRIG_STATUSLINE_RELAY_TIMEOUT_MS: "20",
      });
      expect(run.status).toBe(0);
      // Sidecar write still succeeded even when the relay timed out.
      expect(JSON.parse(fs.readFileSync(outPath, "utf8")).tool_confirmation_pending).toBe(true);
    } finally {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    }
  });
});
