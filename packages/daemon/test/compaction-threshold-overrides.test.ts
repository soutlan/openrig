import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConfigStore } from "../../cli/src/config-store.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { settingsBrowser } from "../src/domain/user-settings/settings-browser.js";
import { configRoutes } from "../src/routes/config.js";
import { compactionBasisTokens, parseCompactionThresholdKey } from "../src/domain/compaction-threshold-overrides.js";

let home: string;
let path: string;
const context = { sessionName: "dev@team", model: "model-a.3" };
const prefix = "policies.codex_compaction";
const model = prefix + ".models.model-a.3.threshold_tokens";
const seat = prefix + ".seats.dev@team.threshold_percent";
const env = "OPENRIG_POLICIES_CODEX_COMPACTION_THRESHOLD_PERCENT";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "limits-"));
  path = join(home, "config.json");
  vi.stubEnv(env, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

it("preserves literal dotted IDs and reloads the next scope after reset across stores", () => {
  const cli = new ConfigStore(path);
  const daemon = new SettingsStore(path);
  const resolve = () => daemon.resolveCodexCompactionPolicy(context).limit;
  expect(resolve()).toMatchObject({ scope: "default", value: 85 });
  cli.set(prefix + ".threshold_percent", "61");
  expect(resolve()).toMatchObject({ scope: "harness", value: 61, source: "file" });
  vi.stubEnv(env, "72");
  expect(resolve()).toMatchObject({ source: "env", value: 72 });
  daemon.set(prefix + ".threshold_tokens", "100");
  expect(resolve()).toMatchObject({ scope: "harness", value: 100, unit: "tokens" });
  cli.set(model, "75");
  expect(JSON.parse(readFileSync(path, "utf8")).policies.codexCompaction.models).toEqual({ "model-a.3": { thresholdTokens: 75 } });
  expect(cli.resolve().policies.codexCompaction.models?.[context.model]?.thresholdTokens).toBe(75);
  daemon.set(seat, "90");
  expect(cli.resolveWithSource(seat)).toEqual(daemon.resolveThresholdSetting(seat));
  expect(resolve()).toMatchObject({ scope: "seat", value: 90, unit: "percent" });
  const tokens = seat.replace("percent", "tokens");
  cli.set(tokens, "1");
  expect(new SettingsStore(path).resolveCodexCompactionPolicy(context).limit).toMatchObject({ unit: "tokens", value: 1 });
  daemon.reset(tokens);
  expect(resolve()?.value).toBe(90);
  cli.reset(seat);
  expect(resolve()).toMatchObject({ scope: "model", value: 75, target: context.model });
  daemon.reset(model);
  expect(resolve()?.value).toBe(100);
  cli.reset(prefix + ".threshold_tokens");
  expect(resolve()?.value).toBe(72);
  daemon.reset(prefix + ".threshold_percent");
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
});

it("rejects malformed or inherited segments and non-integer or unsafe values in both stores", () => {
  for (const id of ["", ".a", "a.", "a..b", "__proto__", "constructor", "prototype", "a.constructor", "a b", "a\u0001"]) {
    expect(parseCompactionThresholdKey(model.replace(context.model, id))).toBeNull();
  }
  expect(parseCompactionThresholdKey(model.replace("codex", "other"))).toBeNull();
  for (const store of [new ConfigStore(path), new SettingsStore(path)]) {
    for (const value of ["0", "-1", "1.5", "1e2", "9007199254740992"]) expect(() => store.set(model, value)).toThrow();
    expect(() => store.set(seat, "101")).toThrow();
    expect(() => store.set(model.replace(context.model, "__proto__"), "1")).toThrow();
  }
});

it("exposes the same saved overrides through HTTP and browser metadata", async () => {
  const store = new SettingsStore(path);
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("settingsStore" as never, store as never); await next(); });
  app.route("/api/config", configRoutes({ home }));
  const url = "/api/config/" + model;
  const post = (value: string) => app.request(url, { method: "POST", body: JSON.stringify({ value }) });
  expect((await post("0")).status).toBe(400);
  expect((await post("250")).status).toBe(200);
  expect(await (await app.request(url)).json()).toMatchObject({ source: "file", value: 250 });
  expect(settingsBrowser(store, null, home).entries.find(e => e.key === model)).toMatchObject({
    value: 250, type: "integer", writeRoute: true, range: { min: 1, max: Number.MAX_SAFE_INTEGER },
  });
  expect((await app.request(url, { method: "DELETE" })).status).toBe(200);
  expect(await (await app.request(url)).json()).toMatchObject({ source: "default", value: "" });
  expect(store.listCompactionThresholdOverrides()).toEqual([]);
});

it("uses the last Codex total or normalized counts, and input only for status lines", () => {
  const usage = { source: "codex_token_count_jsonl", totalInputTokens: 50, totalOutputTokens: 6 };
  expect(compactionBasisTokens({ ...usage, currentUsage: '{"last_token_usage":{"total_tokens":60}}' })).toBe(60);
  expect(compactionBasisTokens({ ...usage, currentUsage: "{" })).toBe(56);
  expect(compactionBasisTokens({ ...usage, totalInputTokens: null })).toBeNull();
  for (const source of ["claude_statusline_json", "antigravity_statusline_json"]) {
    expect(compactionBasisTokens({ ...usage, source })).toBe(50);
  }
});
