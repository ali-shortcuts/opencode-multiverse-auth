// @ts-check
// src/auth/strategies/manual-paste.mjs
//
// Strategy "manual-paste": the existing paste flow, routed through the
// shared normalizer and validator instead of straight into the adapter.
//
// The user pastes one of the shapes the lane already accepts — a bare
// token, a Cookie header, a credential.json export, an email:password
// line — and this strategy hands the raw text back. It never validates
// here: the orchestrator normalizes and probes the result, so a pasted
// value goes through exactly the same checks as a captured one.
//
// isSupported is always true: every provider has a paste path, and it is
// the fallback the chain ends on when no browser strategy can run.

import { safeErrorMessage } from "../../core/errors.mjs"

/**
 * @returns {{ id: string, isSupported: function(string, object): boolean, begin: function(object): Promise<unknown>, onCapture: function(object): null, cancel: function(): void }}
 */
export function createManualPasteStrategy() {
  return {
    id: "manual-paste",

    isSupported() {
      return true
    },

    /**
     * begin({ input }) -> the pasted value, or { needsInput: true } when
     * the caller did not supply one (the host then shows the paste modal).
     *
     * @param {{ input?: unknown }} ctx
     */
    async begin(ctx) {
      const input = typeof ctx?.input === "string" ? ctx.input.trim() : ""
      if (input) return input
      return { needsInput: true }
    },

    onCapture() {
      return null
    },

    cancel() {}
  }
}

/**
 * A safe error for a paste the normalizer refused. The message never
 * contains the pasted value.
 *
 * @param {unknown} error
 * @returns {Error}
 */
export function pasteError(error) {
  const message = safeErrorMessage(error?.message || "That value is not a credential this provider recognises.")
  const out = new Error(message)
  out.code = error?.code || "INVALID_CREDENTIAL"
  return out
}
