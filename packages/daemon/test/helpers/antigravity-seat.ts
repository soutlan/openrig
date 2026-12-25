import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { NativeProcessRow } from "../../src/domain/native-process-lineage.js";

export const AGY_CONVERSATION_ID = "d4e5f6a7-b8c9-4d0e-9f1a-2b3c4d5e6f70";

const FOOTER = "accept-edits · gemini-4-neon-high · ctx 8% · shift+tab mode";
const RULE = "────────────────────────────────────────────────────────";

export const agyScreen = (composer: string, history = "Assistant: Ready for next task.") =>
  [history, RULE, `> ${composer}`, RULE, FOOTER].join("\n");

export const AGY_IDLE_SCREEN = agyScreen("Ask anything...");
export const AGY_DRAFT_SCREEN = agyScreen("refactor the cache layer before merging");
export const AGY_FILE_EDIT_CARD = ["Accept this file edit?", "1. Yes", "2. Always allow edits in this session", "3. No", "↑/↓ Navigate · tab Amend"].join("\n");
export const AGY_QUESTION_CARD = ["Question 1/1: Which database?", "1. SQLite", "2. Postgres", "↑/↓ Navigate · enter Select · esc Skip"].join("\n");

/** A draft that quotes a whole approval card, as the composer shows it. */
export const agyQuotedCardDraft = (card: string) => agyScreen(["why did it ask me this?", ...card.split("\n").map((line) => `  ${line}`)].join("\n"));

/** A pane's shell and the `agy` it runs, both alive; `agy` holds the terminal unless told otherwise. `state: null` leaves run states unread. */
export function agyPane(startedAt: string, opts: { shellPid?: number; agyPid?: number; foreground?: boolean; state?: string | null } = {}): NativeProcessRow[] {
  const shell = opts.shellPid ?? 1000;
  const agy = opts.agyPid ?? 1001;
  const holder = opts.foreground === false ? shell : agy;
  return [
    { pid: shell, ppid: 1, pgid: shell, tpgid: holder, command: "-zsh", executableName: "zsh", startedAt: "2026-12-25T09:00:00.000Z",
      ...(opts.state === null ? {} : { state: "Ss" }) },
    { pid: agy, ppid: shell, pgid: agy, tpgid: holder, command: "agy --no-server --agent openrig-lead", executableName: "agy", startedAt,
      ...(opts.state === null ? {} : { state: opts.state ?? "S+" }) },
  ];
}

export const shellPane = (shellPid = 1000): NativeProcessRow[] => [
  { pid: shellPid, ppid: 1, pgid: shellPid, tpgid: shellPid, command: "-zsh", executableName: "zsh", startedAt: "2026-12-25T09:00:00.000Z" },
];

function varint(value: number): number[] {
  const bytes: number[] = [];
  let n = value;
  while (n >= 0x80) { bytes.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  return [...bytes, n];
}

const field = (id: number, payload: Uint8Array) => Uint8Array.from([...varint(id * 8 + 2), ...varint(payload.byteLength), ...payload]);

/** The conversation DB `agy` keeps, with the workspace it belongs to, as the resume pre-check reads it. */
export function createAgyConversationDb(homeDir: string, conversationId: string, cwd: string): string {
  const dir = path.join(homeDir, ".gemini", "antigravity-cli", "conversations");
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, `${conversationId}.db`);
  const db = new Database(dbPath);
  const text = new TextEncoder();
  db.exec("CREATE TABLE trajectory_metadata_blob (data BLOB);");
  db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(Uint8Array.from([
    ...field(1, field(1, text.encode(`file://${fs.realpathSync(cwd)}`))),
    ...field(6, text.encode(conversationId)),
  ]));
  db.close();
  return dbPath;
}
