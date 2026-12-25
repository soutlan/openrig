// Antigravity (agy) TUI pane classifier, prompt-card detector, composer draft guard,
// input-box annotator, and foreground process lineage verifier.
//
// Designed for interactive `agy --no-server` TUI in tmux:
//  - Recognizes live approval/question/trust cards (`Command`, `Accept this file edit?`,
//    `Allow creation of this file?`, `Question N/M:`, Workspace Trust, Login gate).
//  - Never relies on blind `Esc` dismissal (`Accept this file edit?` ignores `Esc`).
//  - Detects unsent composer drafts (`prompt_draft`, `override_input_present`, and
//    fail-closed `override_input_unknown` for idle-gated sends and steer guards).
//  - Ignores quoted card text appearing in scrollback above an active empty composer.
//  - Verifies live foreground `agy` process lineage inside the bound tmux pane.

import stringWidth from "string-width";
import type { TmuxAdapter } from "./tmux.js";
import type { ComposerInput, ComposerSnapshot } from "../domain/composer-prompts.js";
import { COMPOSER_COLLAPSED_PASTE_PATTERN } from "../domain/composer-prompts.js";
import type { InputBoxAnnotation, InputBoxSpan, PaneActivityClassification } from "../domain/session-transport.js";
import type { NativeProcessLister, NativeProcessRow } from "../domain/native-process-lineage.js";
import { isShellForeground } from "../domain/shell-classifier.js";
import { proveAntigravityPaneProcess, type AntigravityPaneProof } from "./antigravity-process-proof.js";

export type AntigravityPromptKind =
  | "command_approval"
  | "file_edit_approval"
  | "file_create_approval"
  | "permission_approval"
  | "ask_question"
  | "workspace_trust"
  | "login_gate";

export interface AntigravityPromptCard {
  kind: AntigravityPromptKind;
  reason: "permission_prompt" | "selection_prompt" | "hook_trust_gate";
  evidence: string;
  allowsEscDismiss: boolean;
  /** Zero-based index of the card's last matched line in the full screen array. */
  endLine: number;
}

/**
 * Whether `Esc` safely dismisses an Antigravity prompt card.
 * Empirically verified on `agy 1.6.4`: `Accept this file edit?` does NOT dismiss on `Esc`,
 * and blind `Esc` must never be relied upon for approval/trust cards. Only `Question N/M:`
 * (`esc Skip`) explicitly supports `Esc` skip.
 */
export function antigravityPromptAllowsEsc(kind: AntigravityPromptKind): boolean {
  return kind === "ask_question";
}

// ── ANSI / Styled Cell Parser (self-contained so session-transport exports stay untouched) ──

interface StyledCell {
  ch: string;
  faint: boolean;
  inverse: boolean;
}

const ANSI_STRIP_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function stripAntigravityAnsi(text: string): string {
  return text.replace(ANSI_STRIP_RE, "");
}

function isDimColorParam(params: number[], idx: number): { dim: boolean; advance: number } {
  const code = params[idx]!;
  // Standard bright-black / gray foreground (90) is commonly used for placeholders.
  if (code === 90) return { dim: true, advance: 1 };
  // 256-color grayscale ramp 238..248 is frequently used by TUI placeholders.
  if (code === 38 && params[idx + 1] === 5 && params[idx + 2] !== undefined) {
    const color = params[idx + 2]!;
    return { dim: color >= 236 && color <= 248, advance: 3 };
  }
  // 24-bit RGB muted gray (low contrast/mid-gray placeholders).
  if (code === 38 && params[idx + 1] === 2 && params[idx + 4] !== undefined) {
    const r = params[idx + 2]!;
    const g = params[idx + 3]!;
    const b = params[idx + 4]!;
    const spread = Math.max(r, g, b) - Math.min(r, g, b);
    const avg = (r + g + b) / 3;
    return { dim: spread <= 20 && avg >= 70 && avg <= 165, advance: 5 };
  }
  return { dim: false, advance: 1 };
}

function parseStyledScreenLines(styledScreen: string): StyledCell[][] {
  const rawLines = styledScreen.replace(/\r\n/g, "\n").split("\n");
  const result: StyledCell[][] = [];
  let faint = false;
  let dimColor = false;
  let inverse = false;

  for (const rawLine of rawLines) {
    const cells: StyledCell[] = [];
    for (let i = 0; i < rawLine.length; ) {
      if (rawLine[i] === "\x1b") {
        if (rawLine[i + 1] === "[") {
          let j = i + 2;
          while (j < rawLine.length && !/[ -/]*[@-~]/.test(rawLine[j]!)) j++;
          while (j < rawLine.length && rawLine[j]! >= " " && rawLine[j]! <= "/") j++;
          const finalCh = rawLine[j] ?? "";
          if (finalCh === "m") {
            const seq = rawLine.slice(i + 2, j);
            const params = seq === "" ? [0] : seq.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
            for (let p = 0; p < params.length; ) {
              const code = params[p]!;
              if (code === 0) {
                faint = false;
                dimColor = false;
                inverse = false;
                p += 1;
              } else if (code === 2) {
                faint = true;
                p += 1;
              } else if (code === 22) {
                faint = false;
                p += 1;
              } else if (code === 7) {
                inverse = true;
                p += 1;
              } else if (code === 27) {
                inverse = false;
                p += 1;
              } else if (code === 39) {
                dimColor = false;
                p += 1;
              } else if ((code >= 30 && code <= 37) || (code >= 91 && code <= 97)) {
                dimColor = false;
                p += 1;
              } else if (code === 90 || code === 38) {
                const parsed = isDimColorParam(params, p);
                dimColor = parsed.dim;
                p += parsed.advance;
              } else {
                p += 1;
              }
            }
          }
          i = j + 1;
          continue;
        }
        // OSC or other escape sequence
        if (rawLine[i + 1] === "]") {
          let j = i + 2;
          while (j < rawLine.length && rawLine[j] !== "\x07" && !(rawLine[j] === "\x1b" && rawLine[j + 1] === "\\")) j++;
          i = rawLine[j] === "\x1b" ? j + 2 : j + 1;
          continue;
        }
        i += 2;
        continue;
      }
      const cp = rawLine.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      cells.push({ ch, faint: faint || dimColor, inverse });
      i += ch.length;
    }
    result.push(cells);
  }
  return result;
}

// ── Antigravity Composer & Footer Grammar ──

const AGY_RULE_RE = /^[─━═]{3,}(?:\s.*)?$/;
const AGY_BOX_TOP_RE = /^[╭┌][─━═]{3,}[╮┐]?$/;
const AGY_BOX_BOTTOM_RE = /^[╰└][─━═]{3,}[╯┘]?$/;
const AGY_PROMPT_GLYPH_RE = /^([│┃║]\s*)?([>❯›])\s?(.*)$/;
const AGY_NUMBERED_CHOICE_RE = /^[│┃║]?\s*(?:[>❯›]\s*)?\d+[.)]\s+\S/;
const AGY_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^Ask anything(?:\.\.\.|…)?$/i,
  /^Type a message(?:\.\.\.|…)?$/i,
  /^Send a message(?:\.\.\.|…)?$/i,
  /^Message Antigravity(?:\.\.\.|…)?$/i,
  /^Ask Antigravity(?:\.\.\.|…)?$/i,
  /^@ to mention\b/i,
  /^\/ for commands\b/i,
  /^Type your message(?:\.\.\.|…)?$/i,
  /^Auto mode: edits & safe commands auto-approved \(shift\+tab to cycle\)$/i,
  /^Accept-edits mode: file edits auto-approved \(shift\+tab to cycle\)$/i,
  /^Plan mode: research & plan only \(shift\+tab to cycle\)$/i,
  /^Best-of-N mode: parallel arms, \/model to pick models \(shift\+tab to cycle\)$/i,
];

const AGY_FOOTER_PATTERNS: readonly RegExp[] = [
  /^\?\s+for shortcuts\b/i,
  /(?:^|\s)\/agents\b/i,
  /^esc to cancel\b/i,
  /\balt\+\[\s*agents\b/i,
  /\b(?:accept-edits|request-review|bypass|yolo|auto\s*\(sandbox\)|sandbox)\b/i,
  /\bshift\+tab\b.*\b(?:mode|cycle)\b/i,
  /\bctrl\+c\b/i,
  /\bgemini-[a-z0-9._-]+\b/i,
  /\bantigravity\b/i,
  /\b(?:ctx|context)\s*[:(]?\s*\d{1,3}%/i,
  /\b\d{1,3}%\s*(?:ctx|context|used)\b/i,
  /\b(?:effort|thinking)\s*[:=]\s*(?:none|low|medium|high|xhigh|max)\b/i,
  /\b(?:queuedMessages|queue)\b/i,
];

const AGY_ACTIVE_TURN_PATTERNS: readonly RegExp[] = [
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*\S/,
  /\besc to cancel\b/i,
  /\besc to interrupt\b/i,
  /\bCompacting(?:\.\.\.|…|\s+conversation)/i,
  /\b(?:Thinking|Working|Executing|Running tool|Generating)(?:\.\.\.|…)\s*(?:\(\s*\d+[smh]|$)/i,
];

// Live `agy` TUI approval, question, trust, and auth card patterns.
const WORKSPACE_TRUST_HEADER_RE = /\bDo you trust the contents of this (?:project|workspace|folder)\b/i;
const WORKSPACE_TRUST_OPTION_RE = /\bYes,\s*I trust this (?:folder|workspace|project)\b/i;
const LOGIN_GATE_RE = /\b(?:Sign in to Antigravity|Authenticate with Google|Run ['`"]?agy login['`"]?|Waiting for authentication|Please log in to continue)\b/i;
const QUESTION_HEADER_RE = /\bQuestion\s+\d+\s*(?:\/|of)\s*\d+\s*:/i;
const QUESTION_FOOTER_RE = /↑\/↓\s*Navigate\s*·\s*enter\s*Select\s*·\s*esc\s*Skip/i;
const FILE_EDIT_HEADER_RE = /\bAccept this file edit\?/i;
const FILE_CREATE_HEADER_RE = /\bAllow creation of this file\?/i;
const COMMAND_RUN_HEADER_RE = /\bRun this command\?/i;
const REQUESTING_PERMISSION_RE = /\bRequesting permission for:\s*(.*)/i;
const APPROVAL_NAV_FOOTER_RE = /↑\/↓\s*Navigate\s*·\s*tab\s*Amend/i;
const COMMAND_CARD_TITLE_RE = /^[│┃║╭┌─\s]*Command\b/;

export function isAntigravityPlaceholder(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return AGY_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isAntigravityFooterLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return AGY_FOOTER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** A row that opens with the prompt glyph and isn't a menu's highlighted choice. */
function isComposerPromptLine(line: string): boolean {
  return AGY_PROMPT_GLYPH_RE.test(line.trimStart()) && !AGY_NUMBERED_CHOICE_RE.test(line.trim());
}

type CursorPosition = { x: number; y: number };

interface LocatedComposer {
  firstRow: number;
  lastRow: number;
  startCol: number;
  framed: boolean;
  boxed: boolean;
  footerRow: number | null;
  promptGlyph: string;
  rows: string[];
  emptyOrPlaceholder: boolean;
  placeholderText: string | null;
}

function stripBoxRightWall(line: string, boxed: boolean): string {
  if (!boxed) return line.trimEnd();
  return line.replace(/\s*[│┃║]\s*$/, "").trimEnd();
}

/**
 * Locate the live bottom-anchored Antigravity composer region in a screen capture.
 * Returns null if no recognized `agy` composer structure exists on screen.
 */
function locateAntigravityComposer(
  plainLines: readonly string[],
  cursor?: CursorPosition | null,
): LocatedComposer | null {
  // Trim trailing blank lines to find the active bottom band.
  let bottom = plainLines.length - 1;
  while (bottom >= 0 && plainLines[bottom]!.trim() === "") bottom--;
  if (bottom < 0) return null;

  // Footer lines sit strictly below any closing composer rule or prompt line (at most 4 rows
  // above bottom). Never scan past a rule or prompt glyph when identifying footerRow so mode
  // placeholders inside the composer (e.g. `> Auto mode: ... (shift+tab to cycle)`) can never
  // be mistaken for the footer.
  let footerRow: number | null = null;
  let closeRow = -1;
  let boxed = false;
  for (let i = bottom; i >= Math.max(0, bottom - 4); i--) {
    const line = plainLines[i]!;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (AGY_BOX_BOTTOM_RE.test(trimmed)) {
      closeRow = i;
      boxed = true;
      break;
    }
    if (AGY_RULE_RE.test(trimmed)) {
      closeRow = i;
      boxed = false;
      break;
    }
    if (isComposerPromptLine(line)) break;
    if (footerRow === null && isAntigravityFooterLine(line)) {
      footerRow = i;
    }
  }

  // Only treat a bottom rule as a live composer frame when either it sits at the bottom line
  // or a recognized Antigravity footer appears below it.
  if (closeRow > 0 && footerRow === null && closeRow !== bottom) {
    closeRow = -1;
  }

  // Case A: Framed / boxed composer (closing rule or box bottom above the footer).
  if (closeRow > 0) {
    let openRow = -1;
    const indentOf = (line: string) => line.length - line.trimStart().length;
    const closeLine = plainLines[closeRow]!;
    const closeIndent = indentOf(closeLine);
    const closeTrimmed = closeLine.trim();
    for (let i = closeRow - 1; i >= 0; i--) {
      const line = plainLines[i]!;
      const trimmed = line.trim();
      if (!(boxed ? AGY_BOX_TOP_RE.test(trimmed) : AGY_RULE_RE.test(trimmed))) continue;
      // Validate frame geometry before accepting any rule as the opening border so an indented,
      // narrower, or annotated rule inside a multiline draft (even followed by a quoted `>`)
      // can never close off the composer frame early.
      const matchesGeometry = boxed
        ? indentOf(line) === closeIndent && trimmed.length === closeTrimmed.length
        : indentOf(line) <= closeIndent && !/\s/.test(trimmed) && trimmed.length === closeTrimmed.length;
      if (!matchesGeometry) continue;
      openRow = i;
      break;
    }
    if (openRow >= 0 && openRow + 1 < closeRow) {
      const firstRow = openRow + 1;
      const firstLine = plainLines[firstRow]!;
      const match = AGY_PROMPT_GLYPH_RE.exec(firstLine.trimStart());
      if (match && !AGY_NUMBERED_CHOICE_RE.test(firstLine.trim()) && (boxed || indentOf(firstLine) <= closeIndent)) {
        const leadingIndent = firstLine.length - firstLine.trimStart().length;
        const wallPrefix = match[1] ?? "";
        const glyph = match[2]!;
        const afterGlyphIdx = leadingIndent + wallPrefix.length + glyph.length;
        // tmux capture-pane trims trailing whitespace on empty prompt lines (`>`), while agy
        // places the cursor one space after the prompt glyph (`x === afterGlyphIdx + 1`).
        const hasSpace = firstLine[afterGlyphIdx] === " "
          || (firstLine.length === afterGlyphIdx && (!cursor || cursor.y !== firstRow || cursor.x >= afterGlyphIdx + 1));
        const startCol = afterGlyphIdx + (hasSpace ? 1 : 0);
        const rows: string[] = [];
        for (let r = firstRow; r < closeRow; r++) {
          const line = stripBoxRightWall(plainLines[r]!, boxed);
          if (r === firstRow) {
            rows.push(line.slice(startCol));
          } else {
            const stripped = boxed ? line.replace(/^\s*[│┃║]\s?/, "") : line;
            const cont = stripped.startsWith(" ".repeat(Math.min(startCol, 2)))
              ? stripped.slice(Math.min(startCol, 2))
              : stripped.trimStart();
            rows.push(cont);
          }
        }
        const nonEmpty = rows.filter((r) => r.trim().length > 0);
        const placeholder = nonEmpty.length === 1 && isAntigravityPlaceholder(nonEmpty[0]!) ? nonEmpty[0]!.trim() : null;
        return {
          firstRow,
          lastRow: closeRow - 1,
          startCol,
          framed: true,
          boxed,
          footerRow,
          promptGlyph: glyph,
          rows,
          emptyOrPlaceholder: nonEmpty.length === 0 || placeholder !== null,
          placeholderText: placeholder,
        };
      }
    }
    // A closing composer rule sat above the footer, so this is a framed layout. If its
    // opening border or prompt-row validation failed, fail closed rather than falling
    // through into Case B's unframed prompt scan (which could match a quoted `>` inside a draft).
    return null;
  }

  // Case B: Unframed prompt line directly above a recognized `agy` footer.
  const searchEnd = footerRow !== null ? footerRow - 1 : bottom;
  if (footerRow !== null && searchEnd >= 0) {
    for (let i = searchEnd; i >= Math.max(0, searchEnd - 8); i--) {
      const line = plainLines[i]!;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (AGY_NUMBERED_CHOICE_RE.test(trimmed)) return null;
      const match = AGY_PROMPT_GLYPH_RE.exec(line.trimStart());
      if (!match) continue;
      const leadingIndent = line.length - line.trimStart().length;
      const wallPrefix = match[1] ?? "";
      const glyph = match[2]!;
      const afterGlyphIdx = leadingIndent + wallPrefix.length + glyph.length;
      const hasSpace = line[afterGlyphIdx] === " "
        || (line.length === afterGlyphIdx && (!cursor || cursor.y !== i || cursor.x >= afterGlyphIdx + 1));
      const startCol = afterGlyphIdx + (hasSpace ? 1 : 0);
      const rows: string[] = [];
      let lastRow = i;
      for (let r = i; r <= searchEnd; r++) {
        const current = plainLines[r]!;
        if (r > i && current.trim() === "") break;
        if (r > i && AGY_RULE_RE.test(current.trim())) break;
        lastRow = r;
        rows.push(r === i ? current.slice(startCol).trimEnd() : current.slice(Math.min(startCol, current.length)).trimEnd());
      }
      const nonEmpty = rows.filter((r) => r.trim().length > 0);
      const placeholder = nonEmpty.length === 1 && isAntigravityPlaceholder(nonEmpty[0]!) ? nonEmpty[0]!.trim() : null;
      return {
        firstRow: i,
        lastRow,
        startCol,
        framed: false,
        boxed: false,
        footerRow,
        promptGlyph: glyph,
        rows,
        emptyOrPlaceholder: nonEmpty.length === 0 || placeholder !== null,
        placeholderText: placeholder,
      };
    }
  }

  return null;
}

/**
 * Detect a live interactive `agy` prompt card (approval, question, workspace trust, or login gate).
 * Ignores card text that is quoted in scrollback strictly above a complete active composer, and card text a draft holds:
 * what is typed inside a framed composer is never a menu, unless the cursor is known to be somewhere else.
 */
export function detectAntigravityPromptCard(paneContent: string, cursor?: CursorPosition | null): AntigravityPromptCard | null {
  const screenLines = stripAntigravityAnsi(paneContent).replace(/\r\n/g, "\n").split("\n");
  const composer = locateAntigravityComposer(screenLines, cursor);
  const draft = composer?.framed && !composer.emptyOrPlaceholder && (!cursor || (cursor.y >= composer.firstRow && cursor.y <= composer.lastRow))
    ? composer : null;
  const plainLines = draft ? screenLines.map((line, row) => row >= draft.firstRow && row <= draft.lastRow ? "" : line) : screenLines;
  let bottom = plainLines.length - 1;
  while (bottom >= 0 && plainLines[bottom]!.trim() === "") bottom--;
  if (bottom < 0) return null;

  // Scan the bottom 24 lines so tall cards with diffs/commands + status footer remain in view.
  const scanStart = Math.max(0, bottom - 23);
  const windowLines = plainLines.slice(scanStart, bottom + 1);
  const numberedInWindow = windowLines.some((line) => AGY_NUMBERED_CHOICE_RE.test(line.trim()));
  const hasApprovalNav = windowLines.some((line) => APPROVAL_NAV_FOOTER_RE.test(line));
  const hasQuestionFooter = windowLines.some((line) => QUESTION_FOOTER_RE.test(line));

  const cardIsQuotedAboveComposer = (cardLastLine: number): boolean => {
    if (!composer || !composer.emptyOrPlaceholder) return false;
    // If a complete recognized empty composer (with its footer or frame) sits strictly below
    // the card's last line, the card text is conversation history / quoted output, not live chrome.
    if (composer.framed || composer.footerRow !== null) {
      return cardLastLine < composer.firstRow - (composer.framed ? 1 : 0);
    }
    return false;
  };

  const findLastMatchingLine = (re: RegExp): number => {
    for (let i = bottom; i >= scanStart; i--) {
      if (re.test(plainLines[i]!)) return i;
    }
    return -1;
  };

  // 1. Workspace trust gate
  const trustHeader = findLastMatchingLine(WORKSPACE_TRUST_HEADER_RE);
  const trustOption = findLastMatchingLine(WORKSPACE_TRUST_OPTION_RE);
  if (trustHeader >= 0 || trustOption >= 0) {
    const endLine = Math.max(trustHeader, trustOption, numberedInWindow ? findLastMatchingLine(AGY_NUMBERED_CHOICE_RE) : -1);
    if (!cardIsQuotedAboveComposer(endLine)) {
      return {
        kind: "workspace_trust",
        reason: "hook_trust_gate",
        evidence: (plainLines[trustHeader >= 0 ? trustHeader : trustOption] ?? "Workspace trust prompt").trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc("workspace_trust"),
        endLine,
      };
    }
  }

  // 2. Login / authentication gate
  const loginLine = findLastMatchingLine(LOGIN_GATE_RE);
  if (loginLine >= 0 && !cardIsQuotedAboveComposer(loginLine)) {
    return {
      kind: "login_gate",
      reason: "hook_trust_gate",
      evidence: plainLines[loginLine]!.trim(),
      allowsEscDismiss: antigravityPromptAllowsEsc("login_gate"),
      endLine: loginLine,
    };
  }

  // 3. AskQuestion card (`Question N/M:` + numbered choices or `↑/↓ Navigate · enter Select · esc Skip`)
  const questionHeader = findLastMatchingLine(QUESTION_HEADER_RE);
  const questionFooter = findLastMatchingLine(QUESTION_FOOTER_RE);
  if (questionFooter >= 0 || (questionHeader >= 0 && (numberedInWindow || hasQuestionFooter))) {
    const endLine = Math.max(questionHeader, questionFooter, numberedInWindow ? findLastMatchingLine(AGY_NUMBERED_CHOICE_RE) : -1);
    if (!cardIsQuotedAboveComposer(endLine)) {
      return {
        kind: "ask_question",
        reason: "selection_prompt",
        evidence: (plainLines[questionHeader >= 0 ? questionHeader : questionFooter] ?? "Question prompt").trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc("ask_question"),
        endLine,
      };
    }
  }

  // 4. File edit approval (`Accept this file edit?` — Esc does NOT dismiss this card!)
  const fileEditLine = findLastMatchingLine(FILE_EDIT_HEADER_RE);
  if (fileEditLine >= 0) {
    const endLine = Math.max(fileEditLine, hasApprovalNav ? findLastMatchingLine(APPROVAL_NAV_FOOTER_RE) : -1, numberedInWindow ? findLastMatchingLine(AGY_NUMBERED_CHOICE_RE) : -1);
    if (!cardIsQuotedAboveComposer(endLine)) {
      return {
        kind: "file_edit_approval",
        reason: "permission_prompt",
        evidence: plainLines[fileEditLine]!.trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc("file_edit_approval"),
        endLine,
      };
    }
  }

  // 5. File creation approval (`Allow creation of this file?`)
  const fileCreateLine = findLastMatchingLine(FILE_CREATE_HEADER_RE);
  if (fileCreateLine >= 0) {
    const endLine = Math.max(fileCreateLine, hasApprovalNav ? findLastMatchingLine(APPROVAL_NAV_FOOTER_RE) : -1, numberedInWindow ? findLastMatchingLine(AGY_NUMBERED_CHOICE_RE) : -1);
    if (!cardIsQuotedAboveComposer(endLine)) {
      return {
        kind: "file_create_approval",
        reason: "permission_prompt",
        evidence: plainLines[fileCreateLine]!.trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc("file_create_approval"),
        endLine,
      };
    }
  }

  // 6. Command approval (`Run this command?`, `Requesting permission for:` + Command, or Command + numbered choices + `↑/↓ Navigate · tab Amend`)
  const runCmdLine = findLastMatchingLine(COMMAND_RUN_HEADER_RE);
  const reqPermLine = findLastMatchingLine(REQUESTING_PERMISSION_RE);
  const approvalNavLine = findLastMatchingLine(APPROVAL_NAV_FOOTER_RE);
  const cmdTitleLine = findLastMatchingLine(COMMAND_CARD_TITLE_RE);

  if (runCmdLine >= 0) {
    const endLine = Math.max(runCmdLine, approvalNavLine, numberedInWindow ? findLastMatchingLine(AGY_NUMBERED_CHOICE_RE) : -1);
    if (!cardIsQuotedAboveComposer(endLine)) {
      return {
        kind: "command_approval",
        reason: "permission_prompt",
        evidence: plainLines[runCmdLine]!.trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc("command_approval"),
        endLine,
      };
    }
  }

  if (reqPermLine >= 0 && (numberedInWindow || approvalNavLine >= 0)) {
    const endLine = Math.max(reqPermLine, approvalNavLine, numberedInWindow ? findLastMatchingLine(AGY_NUMBERED_CHOICE_RE) : -1);
    if (!cardIsQuotedAboveComposer(endLine)) {
      const isCmd = cmdTitleLine >= 0 || /command/i.test(plainLines[reqPermLine]!);
      const kind: AntigravityPromptKind = isCmd ? "command_approval" : "permission_approval";
      return {
        kind,
        reason: "permission_prompt",
        evidence: plainLines[reqPermLine]!.trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc(kind),
        endLine,
      };
    }
  }

  if (approvalNavLine >= 0 && numberedInWindow) {
    const endLine = Math.max(approvalNavLine, findLastMatchingLine(AGY_NUMBERED_CHOICE_RE));
    if (!cardIsQuotedAboveComposer(endLine)) {
      const kind: AntigravityPromptKind = cmdTitleLine >= 0 ? "command_approval" : "permission_approval";
      return {
        kind,
        reason: "permission_prompt",
        evidence: (plainLines[cmdTitleLine >= 0 ? cmdTitleLine : approvalNavLine] ?? "Permission approval prompt").trim(),
        allowsEscDismiss: antigravityPromptAllowsEsc(kind),
        endLine,
      };
    }
  }

  return null;
}

/**
 * Classify an Antigravity (`agy`) pane capture into OpenRig's pane activity states:
 *  - Active prompt card -> `attention` (`permission_prompt` | `selection_prompt` | `hook_trust_gate`)
 *  - Unsent composer draft -> `attention` (`prompt_draft`)
 *  - Active turn spinner / `esc to cancel` / `Compacting` -> `agent_active`
 *  - Empty recognized `agy` composer -> `agent_idle`
 *  - Unrecognized screen / bare shell -> `unknown` (fail-closed; never guesses idle)
 */
export function classifyAntigravityPaneActivity(
  paneContent: string,
  options: { composerSnapshot?: ComposerSnapshot } = {},
): PaneActivityClassification {
  let effectiveContent = paneContent;
  let snapshotInput: ComposerInput | null = null;
  if (options.composerSnapshot) {
    snapshotInput = inspectAntigravityComposerInput(options.composerSnapshot);
    effectiveContent = stripAntigravityAnsi(options.composerSnapshot.screen);
  }

  const plainLines = stripAntigravityAnsi(effectiveContent).replace(/\r\n/g, "\n").split("\n");
  const nonBlank = plainLines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (nonBlank.length === 0) {
    return { state: "unknown", reason: "empty_capture", evidence: null };
  }

  // 1. Live interactive prompt cards outrank everything else.
  const card = detectAntigravityPromptCard(effectiveContent, options.composerSnapshot?.cursor);
  if (card) {
    return { state: "attention", reason: card.reason, evidence: card.evidence };
  }

  // 2. Check for active turn indicators in the trailing band (above/around composer).
  const composer = locateAntigravityComposer(plainLines, options.composerSnapshot?.cursor);
  const statusWindowEnd = composer ? composer.firstRow : plainLines.length;
  const statusWindowStart = Math.max(0, statusWindowEnd - 8);
  const statusBand = plainLines.slice(statusWindowStart, Math.min(plainLines.length, (composer?.footerRow ?? plainLines.length) + 1));
  let activeIndicator: string | null = null;
  for (let i = statusBand.length - 1; i >= 0; i--) {
    const line = statusBand[i]!.trim();
    if (!line) continue;
    // Skip lines inside the composer itself so typed prose like "Working..." doesn't fake an active turn.
    const absRow = statusWindowStart + i;
    if (composer && absRow >= composer.firstRow && absRow <= composer.lastRow) continue;
    if (AGY_ACTIVE_TURN_PATTERNS.some((pattern) => pattern.test(line))) {
      activeIndicator = line;
      break;
    }
  }

  // 3. Unsent composer draft detection (idle-gated sends and steer guard).
  if (snapshotInput) {
    if (snapshotInput.state === "text") {
      return {
        state: "attention",
        reason: "prompt_draft",
        evidence: snapshotInput.rows.join(" ").trim().slice(0, 120) || "unsent draft in composer",
      };
    }
  } else if (composer && !composer.emptyOrPlaceholder) {
    return {
      state: "attention",
      reason: "prompt_draft",
      evidence: composer.rows.join(" ").trim().slice(0, 120) || "unsent draft in composer",
    };
  }

  // 4. Active turn indicator.
  if (activeIndicator) {
    return { state: "agent_active", reason: "active_turn_indicator", evidence: activeIndicator };
  }

  // 5. Empty recognized `agy` composer -> idle.
  if (composer && composer.emptyOrPlaceholder) {
    return {
      state: "agent_idle",
      reason: "empty_composer",
      evidence: composer.placeholderText ?? `${composer.promptGlyph} (empty)`,
    };
  }

  return { state: "unknown", reason: "unrecognized_screen", evidence: null };
}

function unknownComposerInput(reason: string, cursor?: ComposerSnapshot["cursor"]): ComposerInput {
  return {
    state: "unknown",
    rows: [],
    columns: 0,
    ...(cursor ? { cursor: { ...cursor } } : {}),
    unknownReason: reason,
    cursorAtEnd: false,
    collapsedPaste: null,
  };
}

/**
 * Inspect the live Antigravity composer containing the cursor for `overrideBeforePaste`
 * (`override_input_present` / fail-closed `override_input_unknown`).
 */
export function inspectAntigravityComposerInput(snapshot: ComposerSnapshot | null): ComposerInput {
  if (!snapshot) return unknownComposerInput("capture_unavailable");
  if (snapshot.inMode) return unknownComposerInput("pane_in_mode", snapshot.cursor);
  const { x, y, width, height } = snapshot.cursor;
  if (
    ![x, y, width, height].every(Number.isInteger) ||
    x < 0 ||
    y < 0 ||
    x >= width ||
    y >= height ||
    width < 3 ||
    height < 1
  ) {
    return unknownComposerInput("invalid_cursor", snapshot.cursor);
  }

  const styledLines = parseStyledScreenLines(snapshot.screen);
  const plainLines = styledLines.map((row) => row.map((cell) => cell.ch).join(""));
  if (plainLines.at(-1) === "") {
    plainLines.pop();
    styledLines.pop();
  }
  if (plainLines.length > height || !plainLines[y]) {
    return unknownComposerInput("incomplete_frame", snapshot.cursor);
  }

  // Never classify an active approval/question/trust card as an editable empty composer.
  if (detectAntigravityPromptCard(plainLines.join("\n"), snapshot.cursor)) {
    return unknownComposerInput("active_prompt_card", snapshot.cursor);
  }

  const composer = locateAntigravityComposer(plainLines, snapshot.cursor);
  if (!composer) {
    return unknownComposerInput("unrecognized_composer", snapshot.cursor);
  }
  if (y < composer.firstRow || y > composer.lastRow || x < composer.startCol) {
    return unknownComposerInput("cursor_outside_composer", snapshot.cursor);
  }

  const hasStyling = /\x1b\[/.test(snapshot.screen);
  const rows: string[] = [];
  const rowCells: Array<Array<{ ch: string; faint: boolean; inverse: boolean; col: number }>> = [];
  for (let r = composer.firstRow; r <= composer.lastRow; r++) {
    const rawCells = styledLines[r] ?? [];
    let col = 0;
    const placed = rawCells.map((cell) => {
      const at = col;
      col += stringWidth(cell.ch);
      return { ...cell, col: at };
    });
    const lineText = plainLines[r]!;
    const rightBound = composer.boxed ? lineText.replace(/\s*[│┃║]\s*$/, "").length : lineText.length;
    const startCol = r === composer.firstRow ? composer.startCol : Math.min(composer.startCol, 2);
    const contentCells = placed.filter((cell, idx) => cell.col >= startCol && idx < rightBound);
    while (contentCells.length > 0 && contentCells[contentCells.length - 1]!.ch === " " && !contentCells[contentCells.length - 1]!.inverse) {
      contentCells.pop();
    }
    rowCells.push(contentCells);
    rows.push(contentCells.map((c) => c.ch).join(""));
  }

  const cursorRowIdx = y - composer.firstRow;
  const atStart = cursorRowIdx === 0 && x === composer.startCol;
  const nonSpaceCells = rowCells.flatMap((rc) => rc.filter((c) => c.ch.trim().length > 0));
  const allText = rows.join("\n").trim();

  // Completely blank composer (or single inverse cursor block cell at prompt start).
  if (nonSpaceCells.length === 0) {
    return {
      state: "empty",
      rows: [""],
      columns: Math.max(1, width - composer.startCol - (composer.boxed ? 2 : 0)),
      cursor: { ...snapshot.cursor },
      suggestionRows: [],
      frame: JSON.stringify(["agy", composer.promptGlyph, composer.startCol, width]),
      cursorAtEnd: atStart,
      collapsedPaste: null,
    };
  }

  const allFaint = hasStyling && nonSpaceCells.every((c) => c.faint);
  const placeholder = rows.filter((r) => r.trim().length > 0).length === 1 && isAntigravityPlaceholder(allText);

  // Placeholder / ghost suggestion only when cursor is at start and styling (or known placeholder) confirms it.
  if (atStart && (allFaint || (!hasStyling && placeholder))) {
    return {
      state: "empty",
      rows: [""],
      columns: Math.max(1, width - composer.startCol - (composer.boxed ? 2 : 0)),
      cursor: { ...snapshot.cursor },
      suggestionRows: rows,
      frame: JSON.stringify(["agy", composer.promptGlyph, composer.startCol, width]),
      cursorAtEnd: true,
      collapsedPaste: null,
      ghost: { line: y, offset: composer.startCol, continuationRows: rows.length - 1 },
    };
  }

  // Extract authored prefix if cursor sits before a faint ghost suffix.
  const currentCells = rowCells[cursorRowIdx] ?? [];
  const afterCursor = rowCells.slice(cursorRowIdx).flatMap((rc, idx) =>
    rc.filter((cell) => (idx > 0 || cell.col >= x) && cell.ch.trim().length > 0),
  );
  const beforeCursor = rowCells.slice(0, cursorRowIdx + 1).flatMap((rc, idx) =>
    rc.filter((cell) => (idx < cursorRowIdx || cell.col < x) && cell.ch.trim().length > 0),
  );
  let ghost: ComposerInput["ghost"];
  let suggestionRows: string[] = [];
  const visibleRows = [...rows];
  if (hasStyling && beforeCursor.length > 0 && afterCursor.length > 0 && beforeCursor.every((c) => !c.faint) && afterCursor.every((c) => c.faint)) {
    const beforeOnCursorRow = currentCells.filter((c) => c.col < x).map((c) => c.ch).join("");
    const afterOnCursorRow = currentCells.filter((c) => c.col >= x).map((c) => c.ch).join("");
    suggestionRows = [afterOnCursorRow, ...rows.slice(cursorRowIdx + 1)];
    ghost = { line: y, offset: x, continuationRows: rows.length - cursorRowIdx - 1 };
    visibleRows.splice(cursorRowIdx + 1);
    visibleRows[cursorRowIdx] = beforeOnCursorRow;
  }

  const lastIdx = visibleRows.length - 1;
  const lastRowWidth = stringWidth(visibleRows[lastIdx] ?? "");
  const cursorAtEnd = cursorRowIdx === lastIdx && x === composer.startCol + lastRowWidth;
  const collapsedPaste = visibleRows.length === 1 && COMPOSER_COLLAPSED_PASTE_PATTERN.test(visibleRows[0]!.trim())
    ? visibleRows[0]!.trim()
    : null;

  return {
    state: "text",
    rows: visibleRows,
    columns: Math.max(1, width - composer.startCol - (composer.boxed ? 2 : 0)),
    cursor: { ...snapshot.cursor },
    suggestionRows,
    frame: JSON.stringify(["agy", composer.promptGlyph, composer.startCol, width]),
    cursorAtEnd,
    collapsedPaste,
    ...(ghost ? { ghost } : {}),
  };
}

/** The cursor is in a run of non-blank rows that a prompt line opens: possibly a draft without a frame we recognize. */
function cursorInPromptBlock(plainLines: readonly string[], cursor: CursorPosition): boolean {
  for (let row = cursor.y; row >= 0 && plainLines[row]?.trim(); row--) {
    if (isComposerPromptLine(plainLines[row]!)) return true;
  }
  return false;
}

/**
 * What a deliberate override would type into, read under the delivery lease: a native approval/question/trust menu, or
 * the composer. A card quoted above a composer that holds a draft is not a menu: typing there would join the draft. Nor
 * is one that may itself be draft text, which refuses as unreadable.
 */
export function inspectAntigravityOverrideTarget(
  snapshot: ComposerSnapshot | null,
): { target: "menu"; card: AntigravityPromptCard } | { target: "composer"; input: ComposerInput } {
  const input = inspectAntigravityComposerInput(snapshot);
  if (!snapshot || input.unknownReason !== "active_prompt_card") return { target: "composer", input };
  const plainLines = stripAntigravityAnsi(snapshot.screen).replace(/\r\n/g, "\n").split("\n");
  const card = detectAntigravityPromptCard(plainLines.join("\n"), snapshot.cursor);
  const composer = locateAntigravityComposer(plainLines, snapshot.cursor);
  if (!card) return { target: "composer", input };
  if (composer && !composer.emptyOrPlaceholder) {
    return { target: "composer", input: card.endLine < composer.firstRow
      ? { ...input, state: "text", rows: composer.rows, unknownReason: undefined }
      : { ...input, unknownReason: "ambiguous_prompt_card" } };
  }
  if (cursorInPromptBlock(plainLines, snapshot.cursor)) {
    return { target: "composer", input: { ...input, unknownReason: "ambiguous_prompt_card" } };
  }
  return { target: "menu", card };
}

/**
 * Annotate an Antigravity seat's live input box for `transport.draft_delivery = refuse`
 * and `preserveInput` guards, mirroring `annotateInputBox`.
 */
export function annotateAntigravityInputBox(
  styledScreen: string | null,
  cursor: { x: number; y: number; width: number; height: number } | null,
  opts: {
    cursorMoved?: boolean;
    timedOut?: boolean;
    budgetSpent?: boolean;
    cursorSeenOnce?: { x: number; y: number } | null;
  } = {},
): InputBoxAnnotation {
  const mk = (
    status: InputBoxAnnotation["status"],
    confidence: InputBoxAnnotation["confidence"],
    hint: string,
    input: InputBoxSpan | null = null,
    suggestion: InputBoxSpan | null = null,
    evidence: string[] = [],
  ): InputBoxAnnotation => ({ status, confidence, cursor, input, suggestion, evidence, hint });

  if (opts.timedOut) {
    return mk("unknown", "unknown", "Antigravity input box reads timed out.", null, null, ["input box reads timed out"]);
  }
  if (opts.budgetSpent) {
    return mk("unknown", "unknown", "Antigravity input box budget spent.", null, null, ["input box budget spent"]);
  }
  if (!styledScreen?.trim()) {
    return mk("unknown", "unknown", "The screen could not be read, so the Antigravity input box was not checked.");
  }

  const styledLines = parseStyledScreenLines(styledScreen);
  const plainLines = styledLines.map((row) => row.map((c) => c.ch).join(""));
  if (detectAntigravityPromptCard(plainLines.join("\n"), cursor)) {
    return mk("no-input-box", "high", "An Antigravity interactive prompt card is active rather than the composer.", null, null, ["active prompt card"]);
  }

  const composer = locateAntigravityComposer(plainLines, cursor);
  if (!composer) {
    return mk("no-input-box", "unknown", "No Antigravity input box was recognized on the screen.");
  }

  const outsideBox = (at: { y: number }) => at.y < composer.firstRow || at.y > composer.lastRow;
  const seenOutside = cursor === null && !opts.cursorMoved && opts.cursorSeenOnce != null && outsideBox(opts.cursorSeenOnce);
  const hasStyling = /\x1b\[/.test(styledScreen);

  const rowCells: Array<{ row: number; cells: Array<{ ch: string; faint: boolean; col: number }> }> = [];
  for (let r = composer.firstRow; r <= composer.lastRow; r++) {
    let col = 0;
    const placed = (styledLines[r] ?? []).map((cell) => {
      const at = col;
      col += stringWidth(cell.ch);
      return { ch: cell.ch, faint: cell.faint, col: at };
    });
    const lineText = plainLines[r]!;
    const rightBound = composer.boxed ? lineText.replace(/\s*[│┃║]\s*$/, "").length : lineText.length;
    const startCol = r === composer.firstRow ? composer.startCol : Math.min(composer.startCol, 2);
    let cells = placed.filter((cell, idx) => cell.col >= startCol && idx < rightBound);
    while (cells.length > 0 && !cells[cells.length - 1]!.ch.trim()) cells = cells.slice(0, -1);
    rowCells.push({ row: r, cells });
  }

  const nonEmptyRows = rowCells.filter((r) => r.cells.length > 0);
  if (nonEmptyRows.length === 0) {
    if (cursor !== null && !outsideBox(cursor)) {
      return mk("empty", "high", "The Antigravity input box is empty.", null, null, ["no text in the input box"]);
    }
    if (cursor !== null || seenOutside) {
      return mk("unknown", "unknown", "An empty Antigravity input box was recognized, but the cursor is outside it.", null, null, ["cursor outside the input box"]);
    }
    if (opts.cursorMoved) {
      return mk("unknown", "unknown", "The Antigravity input box read empty, but the cursor moved during capture.", null, null, ["cursor moved during capture"]);
    }
    return mk("unknown", "unknown", "An empty Antigravity input box was recognized, but the cursor was unavailable.", null, null, ["cursor unavailable"]);
  }

  const lastRow = nonEmptyRows[nonEmptyRows.length - 1]!;
  const lastCell = lastRow.cells[lastRow.cells.length - 1]!;
  const end = { row: lastRow.row, col: lastCell.col + stringWidth(lastCell.ch) };
  const text = rowCells.map((r) => r.cells.map((c) => c.ch).join("")).join("\n");
  const fullSpan: InputBoxSpan = { startRow: composer.firstRow, startCol: composer.startCol, endRow: end.row, endCol: end.col, text };
  const textCells = rowCells.flatMap((r) => r.cells.filter((c) => c.ch.trim().length > 0).map((c) => ({ ...c, row: r.row })));
  const allFaint = hasStyling && textCells.every((c) => c.faint);
  const noneFaint = hasStyling && textCells.every((c) => !c.faint);
  const placeholder = isAntigravityPlaceholder(text);

  const inBox = cursor !== null && !outsideBox(cursor);
  const atStart = inBox && cursor!.y === composer.firstRow && cursor!.x === composer.startCol;
  const atEnd = inBox && cursor!.y === end.row && cursor!.x === end.col;

  if (cursor === null || !inBox) {
    if (cursor === null && !opts.cursorMoved && !seenOutside && (allFaint || (!hasStyling && placeholder))) {
      return mk("likely-suggestion", "medium", `The Antigravity input box shows placeholder/suggestion "${text.slice(0, 60)}".`, fullSpan, fullSpan, ["placeholder/faint text"]);
    }
    return mk("unknown", "unknown", `The Antigravity input box shows "${text.slice(0, 60)}"; authorship is unknown.`, fullSpan, null, ["cursor unavailable or outside box"]);
  }

  if (atStart) {
    if (allFaint) {
      return mk("likely-suggestion", "high", `The Antigravity input box shows faint placeholder/suggestion "${text.slice(0, 60)}".`, fullSpan, fullSpan, ["cursor at start", "text drawn faint"]);
    }
    if (!hasStyling && placeholder) {
      return mk("likely-suggestion", "high", `The Antigravity input box shows placeholder "${text.slice(0, 60)}".`, fullSpan, fullSpan, ["cursor at start", "recognized placeholder"]);
    }
    return mk("unknown", "unknown", `The Antigravity input box shows "${text.slice(0, 60)}" with cursor at start; may be a draft.`, fullSpan, null, ["cursor at start", "text not faint"]);
  }

  if (atEnd) {
    return mk("typed", noneFaint ? "high" : "medium", `The Antigravity input box holds unsent text "${text.slice(0, 60)}".`, fullSpan, null, ["cursor at end"]);
  }

  const split = textCells.findIndex((c) => c.row > cursor.y || (c.row === cursor.y && c.col >= cursor.x));
  const before = split < 0 ? textCells : textCells.slice(0, split);
  const after = split < 0 ? [] : textCells.slice(split);
  if (hasStyling && before.length > 0 && after.length > 0 && before.every((c) => !c.faint) && after.every((c) => c.faint)) {
    const suggestionText = after.map((c) => c.ch).join("");
    const suggestionSpan: InputBoxSpan = { startRow: cursor.y, startCol: cursor.x, endRow: end.row, endCol: end.col, text: suggestionText };
    return mk("typed-with-suggestion", "high", `The Antigravity input box holds typed text followed by a faint suggestion.`, fullSpan, suggestionSpan, ["cursor inside text", "faint suffix"]);
  }
  if (noneFaint || !hasStyling) {
    return mk("typed", "medium", `The Antigravity input box holds unsent text "${text.slice(0, 60)}".`, fullSpan, null, ["cursor inside text"]);
  }
  return mk("unknown", "unknown", `The Antigravity input box shows "${text.slice(0, 60)}"; authorship is unknown.`, fullSpan, null, ["mixed styling"]);
}

export type AntigravityForegroundVerification =
  | { ok: true; panePid: number; process: NativeProcessRow }
  | { ok: false; reason: Extract<AntigravityPaneProof, { ok: false }>["reason"] | "shell_foreground"; paneCommand?: string | null };

/**
 * Verify the bound pane's unique live foreground `agy` through the shared proof, naming a foreground shell when that is
 * what the pane shows instead.
 */
export async function verifyAntigravityForegroundProcess(input: {
  target: string;
  tmux: Pick<TmuxAdapter, "getPanePid" | "getPaneCommand">;
  listProcesses?: NativeProcessLister;
  expectedPanePid?: number | null;
}): Promise<AntigravityForegroundVerification> {
  const proof = await proveAntigravityPaneProcess(input);
  if (proof.ok) return { ok: true, panePid: proof.panePid, process: proof.process };
  if (proof.reason === "pane_pid_unavailable" || proof.reason === "pane_pid_changed" || proof.reason === "process_table_unavailable") {
    return { ok: false, reason: proof.reason };
  }
  const paneCommand = await input.tmux.getPaneCommand(input.target).catch(() => null);
  if (proof.reason === "no_agy_process" && paneCommand && isShellForeground(paneCommand)) {
    return { ok: false, reason: "shell_foreground", paneCommand };
  }
  return { ok: false, reason: proof.reason, paneCommand };
}
