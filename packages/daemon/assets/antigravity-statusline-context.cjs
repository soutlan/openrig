#!/usr/bin/env node
"use strict";

// OpenRig Antigravity Status Line Context Collector
// Reads Antigravity CLI (`agy`) statusLine JSON from stdin, translates
// transcript_path -> sibling transcript_full.jsonl, atomically writes the
// OpenRig context sidecar, and asynchronously relays tool_confirmation_pending
// edge transitions (PermissionPromptConfirmed / PermissionPromptCleared)
// best-effort.
//
// Invariant: MUST ALWAYS exit 0 within <50ms so `agy`'s 30-failure statusLine
// auto-disable kill switch can never trip.
//
// Usage: node antigravity-statusline-context.cjs <context-output-path-or-dir>

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const SOURCE = "antigravity_statusline";
const DEFAULT_RELAY_TIMEOUT_MS = 30;
const MAX_RELAY_TIMEOUT_MS = 45;

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * Translate agy's truncated `transcript.jsonl` path to the sibling untruncated
 * `transcript_full.jsonl` file. Suppresses placeholder paths emitted before a
 * conversation UUID is allocated (e.g. `.../brain/.system_generated/logs/...`).
 */
function translateTranscriptPath(rawTranscriptPath, conversationId) {
  const trimmed = firstString(rawTranscriptPath);
  if (!trimmed) return null;
  if (!conversationId && /[\\/]brain[\\/]\.system_generated[\\/]/.test(trimmed)) {
    return null;
  }
  const base = path.basename(trimmed);
  if (base === "transcript.jsonl") {
    return path.join(path.dirname(trimmed), "transcript_full.jsonl");
  }
  return trimmed;
}

function buildAntigravitySample(raw, env = process.env, now = () => new Date()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;

  const conversationId = firstString(raw.conversation_id, raw.session_id);
  const sessionName = firstString(env.OPENRIG_SESSION_NAME, env.RIGGED_SESSION_NAME);
  const occupantGeneration = firstString(env.OPENRIG_OCCUPANT_GENERATION, env.RIGGED_OCCUPANT_GENERATION);
  const transcriptPath = translateTranscriptPath(raw.transcript_path, conversationId);

  const cw = raw.context_window && typeof raw.context_window === "object" && !Array.isArray(raw.context_window)
    ? {
        context_window_size: typeof raw.context_window.context_window_size === "number" ? raw.context_window.context_window_size : null,
        used_percentage: typeof raw.context_window.used_percentage === "number" ? raw.context_window.used_percentage : null,
        remaining_percentage: typeof raw.context_window.remaining_percentage === "number" ? raw.context_window.remaining_percentage : null,
        total_input_tokens: typeof raw.context_window.total_input_tokens === "number" ? raw.context_window.total_input_tokens : null,
        total_output_tokens: typeof raw.context_window.total_output_tokens === "number" ? raw.context_window.total_output_tokens : null,
        current_usage: raw.context_window.current_usage ?? null,
      }
    : null;

  const rawModel = raw.model && typeof raw.model === "object" && !Array.isArray(raw.model) ? raw.model : null;
  const model = rawModel
    ? {
        id: firstString(rawModel.id),
        effort: firstString(rawModel.effort),
        ...(firstString(rawModel.display_name) ? { display_name: firstString(rawModel.display_name) } : {}),
      }
    : null;

  const quota = raw.quota && typeof raw.quota === "object" && !Array.isArray(raw.quota) ? raw.quota : null;
  const agent = raw.agent && typeof raw.agent === "object" && firstString(raw.agent.name)
    ? { name: firstString(raw.agent.name) }
    : null;
  const sandbox = raw.sandbox && typeof raw.sandbox === "object" && !Array.isArray(raw.sandbox)
    ? { enabled: raw.sandbox.enabled === true }
    : null;

  return {
    source: SOURCE,
    ...(cw ? { context_window: cw } : {}),
    session_id: conversationId,
    conversation_id: conversationId,
    session_name: sessionName,
    occupant_generation: occupantGeneration,
    transcript_path: transcriptPath,
    model,
    cli_version: firstString(raw.version),
    agent_state: firstString(raw.agent_state),
    tool_confirmation_pending: raw.tool_confirmation_pending === true,
    quota,
    ...(agent ? { agent } : {}),
    ...(firstString(raw.cycle_mode) ? { cycle_mode: firstString(raw.cycle_mode) } : {}),
    ...(sandbox ? { sandbox } : {}),
    sampled_at: now().toISOString(),
  };
}

function resolveOutputPath(target, raw, env = process.env) {
  if (!target) return null;
  if (target.endsWith(".json")) return target;
  const sessionKey = firstString(
    env.OPENRIG_SESSION_NAME,
    env.RIGGED_SESSION_NAME,
    raw && raw.conversation_id,
    raw && raw.session_id,
  );
  if (!sessionKey) return null;
  const safe = String(sessionKey).replace(/[^a-zA-Z0-9@._-]/g, "_");
  return path.join(target, safe + ".json");
}

function readPreviousSidecar(outputPath) {
  try {
    if (!fs.existsSync(outputPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(outputPath, value) {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${outputPath}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(value), "utf8");
    fs.renameSync(tmpPath, outputPath);
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

function detectToolConfirmationTransition(previous, current) {
  if (!current) return null;
  const sameOwner = previous
    && previous.source === SOURCE
    && (previous.session_name ?? null) === (current.session_name ?? null)
    && (previous.occupant_generation ?? null) === (current.occupant_generation ?? null);
  const prevPending = sameOwner ? previous.tool_confirmation_pending === true : false;
  const nextPending = current.tool_confirmation_pending === true;
  if (prevPending === nextPending) return null;
  return nextPending ? "PermissionPromptConfirmed" : "PermissionPromptCleared";
}

function buildEdgeRelayPayload(hookEvent, sample, env = process.env) {
  const sessionName = firstString(sample.session_name, env.OPENRIG_SESSION_NAME, env.RIGGED_SESSION_NAME);
  const nodeId = firstString(env.OPENRIG_NODE_ID, env.RIGGED_NODE_ID);
  if (!sessionName && !nodeId) return null;

  return {
    sessionName,
    nodeId,
    runtime: "antigravity",
    generation: firstString(sample.occupant_generation, env.OPENRIG_OCCUPANT_GENERATION, env.RIGGED_OCCUPANT_GENERATION),
    hookEvent,
    subtype: "tool_confirmation",
    occurredAt: sample.sampled_at || new Date().toISOString(),
    relayRoute: "managed",
    ...(sample.conversation_id ? { sessionId: sample.conversation_id } : {}),
    transcriptPathPresent: typeof sample.transcript_path === "string" && sample.transcript_path.length > 0,
    ...(sample.transcript_path ? { transcriptPath: sample.transcript_path } : {}),
  };
}

function resolveEndpoint(env = process.env) {
  let baseUrl = firstString(env.OPENRIG_URL, env.RIGGED_URL);
  let token = firstString(env.OPENRIG_ACTIVITY_HOOK_TOKEN, env.RIGGED_ACTIVITY_HOOK_TOKEN);

  if (!baseUrl) {
    const port = firstString(env.OPENRIG_PORT, env.RIGGED_PORT);
    if (port) {
      const host = firstString(env.OPENRIG_HOST, env.RIGGED_HOST) || "127.0.0.1";
      baseUrl = `http://${host}:${port}`;
    }
  }

  if (!baseUrl || !token) {
    try {
      const home = firstString(env.OPENRIG_HOME, env.RIGGED_HOME) || path.join(os.homedir(), ".openrig");
      const parsed = JSON.parse(fs.readFileSync(path.join(home, "activity-endpoint.json"), "utf8"));
      if (!baseUrl && typeof parsed.baseUrl === "string" && parsed.baseUrl.length > 0) baseUrl = parsed.baseUrl;
      if (!token && typeof parsed.token === "string" && parsed.token.length > 0) token = parsed.token;
    } catch {
      // best-effort discovery
    }
  }

  return { baseUrl, token };
}

function resolveRelayTimeoutMs(env = process.env) {
  const raw = Number(env.OPENRIG_STATUSLINE_RELAY_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 5) {
    return Math.min(Math.floor(raw), MAX_RELAY_TIMEOUT_MS);
  }
  return DEFAULT_RELAY_TIMEOUT_MS;
}

function postEdgeRelayBestEffort(payload, env = process.env) {
  if (!payload) return Promise.resolve();
  const { baseUrl, token } = resolveEndpoint(env);
  if (!baseUrl || !token) return Promise.resolve();

  const timeoutMs = resolveRelayTimeoutMs(env);
  return new Promise((resolve) => {
    let settled = false;
    let request = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        if (request) request.destroy();
      } catch {
        // ignore
      }
      done();
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    try {
      const url = new URL("/api/activity/hooks", baseUrl);
      const client = url.protocol === "http:" ? require("node:http") : url.protocol === "https:" ? require("node:https") : null;
      if (!client) return done();
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      request = client.request(url, {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          "authorization": `Bearer ${token}`,
          "content-length": body.length,
        },
      }, (response) => {
        response.on("error", () => {});
        try { request.destroy(); } catch { /* ignore */ }
        done();
      });
      request.on("error", done);
      request.end(body);
    } catch {
      done();
    }
  });
}

async function collectAntigravityStatusLine(inputText, outputTarget, env = process.env, now = () => new Date()) {
  if (!outputTarget) return { wrote: false, relayedEvent: null };
  let raw;
  try {
    raw = JSON.parse(inputText);
  } catch {
    return { wrote: false, relayedEvent: null };
  }

  const sample = buildAntigravitySample(raw, env, now);
  if (!sample) return { wrote: false, relayedEvent: null };

  const outputPath = resolveOutputPath(outputTarget, raw, env);
  if (!outputPath) return { wrote: false, relayedEvent: null };

  const previous = readPreviousSidecar(outputPath);
  try {
    writeJsonAtomic(outputPath, sample);
  } catch {
    return { wrote: false, relayedEvent: null };
  }

  const transition = detectToolConfirmationTransition(previous, sample);
  if (transition) {
    const relayPayload = buildEdgeRelayPayload(transition, sample, env);
    if (relayPayload) {
      await postEdgeRelayBestEffort(relayPayload, env);
    }
  }

  return { wrote: true, outputPath, sample, relayedEvent: transition };
}

function runCli() {
  // Never emit a non-zero exit code; agy auto-disables statusLine after 30 failures.
  process.on("uncaughtException", () => process.exit(0));
  process.on("unhandledRejection", () => process.exit(0));

  const outputTarget = process.argv[2];
  if (!outputTarget) {
    process.exit(0);
  }

  let input = "";
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    process.exit(0);
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
  });
  process.stdin.on("error", finish);
  process.stdin.on("end", () => {
    collectAntigravityStatusLine(input, outputTarget, process.env)
      .then(finish, finish);
  });
}

if (require.main === module) {
  runCli();
}

module.exports = {
  SOURCE,
  translateTranscriptPath,
  buildAntigravitySample,
  resolveOutputPath,
  detectToolConfirmationTransition,
  buildEdgeRelayPayload,
  resolveEndpoint,
  postEdgeRelayBestEffort,
  collectAntigravityStatusLine,
};
