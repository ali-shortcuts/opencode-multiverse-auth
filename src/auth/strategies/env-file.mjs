// @ts-check
// src/auth/strategies/env-file.mjs
//
// Strategy "env-file": non-interactive injection for headless and CI.
//
//   MAGPIE_MULTIVERSE_<PROVIDER>_CREDENTIAL       the credential itself
//   MAGPIE_MULTIVERSE_<PROVIDER>_CREDENTIAL_FILE  a path to a file holding it
//
// The variable wins when both are set. The file is read as UTF-8 and
// trimmed; a file that cannot be read is a hard failure with a safe
// message (the path is named — it is not a secret — the contents never
// are). When neither is set the strategy is not supported, so the
// orchestrator skips it cleanly instead of failing the sign-in.
//
// The value is never logged. The strategy hands the raw text back and the
// orchestrator normalizes and probes it, exactly like a paste.

import { readFileSync } from "node:fs"
import { safeErrorMessage } from "../../core/errors.mjs"

/**
 * @param {string} providerId
 * @returns {{ value: string, file: string }}
 */
export function envNames(providerId) {
  const name = String(providerId || "").toUpperCase().replace(/[^A-Z0-9]/g, "_")
  return {
    value: `MAGPIE_MULTIVERSE_${name}_CREDENTIAL`,
    file: `MAGPIE_MULTIVERSE_${name}_CREDENTIAL_FILE`
  }
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ id: string, isSupported: function(string, object): boolean, begin: function(object): Promise<unknown>, onCapture: function(object): null, cancel: function(): void }}
 */
export function createEnvFileStrategy(env = process.env) {
  return {
    id: "env-file",

    isSupported(providerId) {
      const names = envNames(providerId)
      return Boolean((env[names.value] || "").trim() || (env[names.file] || "").trim())
    },

    /**
     * begin({ provider }) -> the raw credential text.
     *
     * @param {{ provider?: { id?: string } }} ctx
     */
    async begin(ctx) {
      const providerId = String(ctx?.provider?.id || "")
      const names = envNames(providerId)
      const direct = (env[names.value] || "").trim()
      if (direct) return direct
      const file = (env[names.file] || "").trim()
      if (!file) {
        const error = new Error(
          `No credential configured for ${providerId || "this provider"} ` +
            `(set ${names.value} or ${names.file}).`
        )
        error.code = "ENV_CREDENTIAL_MISSING"
        throw error
      }
      try {
        const text = readFileSync(file, "utf8").trim()
        if (!text) {
          const error = new Error(`The credential file ${file} is empty.`)
          error.code = "ENV_CREDENTIAL_EMPTY"
          throw error
        }
        return text
      } catch (error) {
        if (error?.code === "ENV_CREDENTIAL_EMPTY") throw error
        const out = new Error(
          `Could not read the credential file ${file}: ${safeErrorMessage(error?.message || "unreadable")}`
        )
        out.code = "ENV_FILE_UNREADABLE"
        throw out
      }
    },

    onCapture() {
      return null
    },

    cancel() {}
  }
}
