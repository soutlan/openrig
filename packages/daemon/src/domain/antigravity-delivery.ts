// What stands between a send and an Antigravity (`agy`) pane: the inspection a deliberate override (Steer) runs under the
// delivery lease, and the screen check an automated send needs before a fresh hook may vouch for the seat.

import { inspectAntigravityOverrideTarget } from "../adapters/antigravity-pane-classifier.js";
import type { ComposerSnapshot } from "./composer-prompts.js";
import { DeliveryGuardError, type GuardTarget } from "./seat-delivery-guard.js";
import type { ExistingInput, OverrideInputAudit } from "./session-transport.js";
import type { AgentActivity } from "./types.js";

type AuditResult = { ok: true } | { ok: false; reason: string };

/**
 * The check an override runs right before its paste, whatever readiness said: a draft is itself `needs_input`, so
 * readiness alone can't tell an unsent draft from the native menu an override is meant to answer. Typed text refuses
 * (`override_input_present`), an unreadable composer refuses (`override_input_unknown`), and only a menu that is still on
 * screen, or an empty composer, is typed into. Overriding a prompt always needs a persisted audit record.
 */
export function antigravityOverrideCheck(input: {
  readiness: AgentActivity;
  target: GuardTarget;
  /** The operator explicitly chose to type without looking. */
  unchecked: boolean;
  capture: () => Promise<ComposerSnapshot | null>;
  audit: (seen?: OverrideInputAudit) => AuditResult;
  report: (existing: ExistingInput) => void;
  advise: (message: string) => void;
}): () => Promise<void> {
  const atPrompt = input.readiness.state === "needs_input";
  const requireAudit = (record: AuditResult) => {
    if (record.ok) return;
    if (atPrompt) {
      throw new DeliveryGuardError("prompt_override_audit_unavailable",
        `--dangerously-interact requires an auditable override record, which could not be persisted (${record.reason}). No text was sent.`);
    }
    input.advise(`prompt-override: audit unavailable (${record.reason}).`);
  };
  return async () => {
    const seen = input.unchecked ? null : inspectAntigravityOverrideTarget(await input.capture());
    if (seen?.target === "menu" && atPrompt) return requireAudit(input.audit());

    const composer = seen?.target === "composer" ? seen.input : null;
    const classification: ExistingInput["classification"] = input.unchecked ? "not_checked"
      : !composer || composer.state === "unknown" ? "unreadable"
        : composer.state === "text" ? "typed_or_pasted" : composer.ghost ? "suggestion_only" : "empty";
    const rows = composer?.rows ?? [];
    const suggestionRows = composer?.suggestionRows ?? [];
    // A menu readiness didn't report opened since: this override wasn't written to answer it.
    const unread = composer?.unknownReason ?? (seen?.target === "menu" ? "active_prompt_card" : undefined);
    input.report({ target: input.target, classification, rows, suggestionRows, cursor: composer?.cursor ?? null,
      fullContentsVisible: !!composer && composer.state !== "unknown" && !composer.collapsedPaste, ...(unread ? { reason: unread } : {}), cleared: false });
    const stopped = classification === "typed_or_pasted" || classification === "unreadable";
    const record = input.audit({ classification, visibleRows: rows.length, suggestionRows: suggestionRows.length,
      choice: input.unchecked ? "type_without_checking" : "inspect", outcome: stopped ? "stopped" : "proceed", clearAttempted: false });
    if (classification === "typed_or_pasted") {
      throw new DeliveryGuardError("override_input_present",
        "Existing typed or pasted input (author unknown). Nothing was typed. Inspect the shown input, deliberately clear the prompt with native/tmux controls, then retry. Manual clearing is outside OpenRig's lease and observation checks and is not recorded.");
    }
    if (classification === "unreadable") {
      throw new DeliveryGuardError("override_input_unknown",
        "Antigravity composer input could not be verified empty (unreadable screen or active prompt card). Nothing was typed. Inspect the pane before retrying.");
    }
    requireAudit(record);
    if (input.unchecked) input.advise("Input was not checked or cleared; this send may join or submit existing text.");
  };
}

/** The pane couldn't be captured at all, as opposed to a screen that was read and not recognized. */
const UNREAD_PANE_REASONS: ReadonlySet<string> = new Set(["capture_failed", "empty_capture", "tmux_unavailable", "session_missing"]);

/** No automated send types into a pane nobody could look at: an unseen card or draft would take the text and its Enter. */
export function antigravityPaneUnread(runtime: string | null, readiness: AgentActivity): boolean {
  return runtime === "antigravity" && readiness.state === "unknown" && UNREAD_PANE_REASONS.has(readiness.reason);
}

/**
 * `agy` posts no hook for a card that opens after Stop, nor for a draft. So the current screen refuses with whatever
 * waits there, and no idle or running hook vouches for one that couldn't be captured. Null lets the hook stand.
 */
export function antigravityPaneVeto(runtime: string | null, hook: AgentActivity, pane: AgentActivity): AgentActivity | null {
  if (runtime !== "antigravity") return null;
  if (pane.state === "needs_input") return pane;
  return hook.state !== "needs_input" && antigravityPaneUnread(runtime, pane) ? pane : null;
}
