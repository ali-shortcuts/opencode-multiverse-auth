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
import { codedError, errorCode, errorMessage } from "../../core/errors.mjs"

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
 * @returns {import("../../core/types.mjs").AuthStrategy}
 */
export function createEnvFileStrategy(env = process.env) {
  return {
    id: "env-file",

    /**
     * @param {import("../../core/types.mjs").SignInProvider | string} provider
     * @returns {boolean}
     */
    isSupported(provider) {
      const id = typeof provider === "string" ? provider : provider?.id || ""
      const names = envNames(id)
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
        throw codedError(
          "ENV_CREDENTIAL_MISSING",
          `No credential configured for ${providerId || "this provider"} ` +
            `(set ${names.value} or ${names.file}).`
        )
      }
      try {
        const text = readFileSync(file, "utf8").trim()
        if (!text) {
          throw codedError("ENV_CREDENTIAL_EMPTY", `The credential file ${file} is empty.`)
        }
        return text
      } catch (error) {
        if (errorCode(error) === "ENV_CREDENTIAL_EMPTY") throw error
        throw codedError(
          "ENV_FILE_UNREADABLE",
          `Could not read the credential file ${file}: ${errorMessage(error, "unreadable")}`
        )
      }
    },

    onCapture() {
      return null
    },

    cancel() {}
  }
}
