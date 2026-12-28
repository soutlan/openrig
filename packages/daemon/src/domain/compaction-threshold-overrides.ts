export type Harness = "claude" | "codex" | "antigravity";
export interface ThresholdContext { sessionName: string; model?: string | null }
interface ScopeSettings { thresholdTokens?: number; thresholdPercent?: number }
export interface ThresholdOverrides {
  thresholdTokens?: number;
  models?: Record<string, ScopeSettings>;
  seats?: Record<string, ScopeSettings>;
}

export interface CompactionLimit {
  unit: "tokens" | "percent";
  value: number;
  scope: "seat" | "model" | "harness" | "default";
  source: "file" | "env" | "default";
  key: string;
  target: string | null;
}

type Config = Record<string, unknown>;
function object(value: unknown): Config {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Config : {};
}

function validTarget(id: string) {
  return !/[\s\p{Cc}]/u.test(id) && id.split(".").every(part =>
    part && !["__proto__", "constructor", "prototype"].includes(part));
}

// Split at the fixed prefix and suffix only. Dots inside a model name are literal.
export function parseCompactionThresholdKey(key: string) {
  const match = /^policies\.(claude|codex|antigravity)_compaction\.(?:(models|seats)\.(.+)\.)?threshold_(tokens|percent)$/.exec(key);
  if (!match) return null;
  const [, harness, group, id, unit] = match;
  if (group ? !validTarget(id!) : unit === "percent") return null; // Existing static percent setting.
  const path = ["policies", harness + "Compaction"];
  if (group) path.push(group, id!);
  path.push(unit === "tokens" ? "thresholdTokens" : "thresholdPercent");
  return { key, path, max: unit === "tokens" ? Number.MAX_SAFE_INTEGER : 100 };
}

type Parsed = NonNullable<ReturnType<typeof parseCompactionThresholdKey>>;
export function coerceThreshold(parsed: Parsed, raw: string) {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > parsed.max) {
    throw new Error(`Invalid value for ${parsed.key}: expected an integer in [1, ${parsed.max}]`);
  }
  return value;
}

export function resolveCompactionThresholdSetting(config: Config, parsed: Parsed) {
  let value: unknown = config;
  for (const part of parsed.path) {
    const parent = object(value);
    value = Object.hasOwn(parent, part) ? parent[part] : undefined;
  }
  // An absent override is unset, never a zero-token trigger.
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= parsed.max
    ? { value, source: "file" as const, defaultValue: "" }
    : { value: "", source: "default" as const, defaultValue: "" };
}

export function resolveCompactionThreshold(input: ThresholdContext & {
  config: Config; harness: Harness; fallbackPercent: number; fallbackSource: CompactionLimit["source"];
}): CompactionLimit {
  const { config, harness, sessionName, model, fallbackPercent, fallbackSource } = input;
  const prefix = `policies.${harness}_compaction`;
  for (const [scope, target] of [["seat", sessionName], ["model", model], ["harness", null]] as const) {
    if (scope !== "harness" && !target) continue;
    const base = target ? `${prefix}.${scope}s.${target}` : prefix;
    for (const unit of ["tokens", "percent"] as const) {
      const key = `${base}.threshold_${unit}`;
      const parsed = parseCompactionThresholdKey(key);
      if (!parsed) continue;
      const { value } = resolveCompactionThresholdSetting(config, parsed);
      if (typeof value === "number") return { unit, value, scope, source: "file", key, target: target ?? null };
    }
  }
  return { unit: "percent", value: fallbackPercent, scope: fallbackSource === "default" ? "default" : "harness",
    source: fallbackSource, key: prefix + ".threshold_percent", target: null };
}

export function listCompactionThresholdOverrides(config: Config) {
  const entries: Array<{ key: string; value: number }> = [];
  function add(key: string) {
    const parsed = parseCompactionThresholdKey(key);
    if (!parsed) return;
    const { value } = resolveCompactionThresholdSetting(config, parsed);
    if (typeof value === "number") entries.push({ key, value });
  }
  for (const harness of ["claude", "codex", "antigravity"]) {
    const prefix = `policies.${harness}_compaction`;
    const policy = object(object(config.policies)[harness + "Compaction"]);
    add(prefix + ".threshold_tokens");
    for (const scope of ["models", "seats"]) {
      for (const id of Object.keys(object(policy[scope]))) {
        for (const unit of ["tokens", "percent"]) add(`${prefix}.${scope}.${id}.threshold_${unit}`);
      }
    }
  }
  return entries;
}

export function compactionBasisTokens(usage: {
  source?: string | null; currentUsage?: string | null;
  totalInputTokens?: number | null; totalOutputTokens?: number | null;
}): number | null {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const input = usage.totalInputTokens;
  if (usage.source === "codex_token_count_jsonl") {
    try {
      const total = usage.currentUsage && JSON.parse(usage.currentUsage)?.last_token_usage?.total_tokens;
      if (valid(total)) return total;
    } catch { /* Older or partial rows can still have normalized counts. */ }
    if (!valid(input)) return null;
    const total = input + (usage.totalOutputTokens ?? 0);
    return valid(total) ? total : null;
  }
  return valid(input) ? input : null;
}
