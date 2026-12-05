// test/template.test.mjs
//
// src/adapters/_template.mjs is what someone copies to add a provider. If it
// drifts from the registry contract, the next adapter starts broken and the
// copy-paster has no way to tell. So the skeleton is held to the same
// contract as the real adapters.

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

import { templateAdapter } from "../src/adapters/_template.mjs"
import { defineProvider } from "../src/registry.mjs"

const defaults = [
  "apiBase",
  "modelsPath",
  "usagePath",
  "checkinPath",
  "oauthTokenPath",
  "chatPath",
  "timeoutMs",
  "metaTimeoutMs",
  "maxRetries",
  "modelsTtlMs",
  "usageTtlMs",
  "authScheme"
]

describe("template: it satisfies the registry contract", () => {
  test("the fields the registry reads are all present", () => {
    for (const key of ["id", "label", "sdk", "bridge", "defaults", "modelDefaults", "fallbackModels"]) {
      expect({ key, present: templateAdapter[key] !== undefined }).toEqual({ key, present: true })
    }
  })

  test("every default the registry reads is declared", () => {
    for (const key of defaults) {
      expect({ key, declared: templateAdapter.defaults[key] !== undefined }).toEqual({ key, declared: true })
    }
  })

  test("it instantiates through defineProvider and registers a provider", async () => {
    const plugin = await defineProvider(templateAdapter)({}, {
      apiBase: "http://127.0.0.1:8899/v1",
      vault: false
    })
    const config = { provider: {} }
    await plugin.config(config)
    expect(Object.keys(config.provider)).toEqual(["template"])
    expect(config.provider.template.models).toBe(templateAdapter.fallbackModels)
  })

  test("it offers a sign-in method and reports models before sign-in", async () => {
    const plugin = await defineProvider(templateAdapter)({}, {
      apiBase: "http://127.0.0.1:8899/v1",
      vault: false
    })
    expect(plugin.auth.methods.map((m) => m.type)).toContain("api")
    const models = await plugin.provider.models({ models: templateAdapter.fallbackModels }, {})
    expect(Object.keys(models)).toEqual(["template-default"])
  })

  test("it resolves an api key and refuses nothing-credentials", () => {
    expect(templateAdapter.credentialOf({ type: "api", key: "  sk-123  " })).toEqual({
      kind: "key",
      value: "sk-123"
    })
    expect(templateAdapter.credentialOf({ type: "api", key: "" })).toBeNull()
    expect(templateAdapter.credentialOf(null)).toBeNull()
  })

  test("an oauth access token is accepted as a key", () => {
    expect(templateAdapter.credentialOf({ type: "oauth", access: "tok" })).toEqual({ kind: "key", value: "tok" })
  })
})

describe("template: it does not advertise a channel it lacks", () => {
  test("attachments are off in both the defaults and the fallback model", () => {
    expect(templateAdapter.modelDefaults.attachment).toBe(false)
    for (const model of Object.values(templateAdapter.fallbackModels)) {
      expect({ model: model.id, attachment: model.attachment }).toEqual({ model: model.id, attachment: false })
    }
  })

  test("the skeleton is not exported by index.mjs", async () => {
    // It must never reach magpie until someone wires it up deliberately.
    const { _internal } = await import("../index.mjs")
    for (const value of Object.values(_internal)) {
      if (value && typeof value === "object" && value.id) {
        expect({ id: value.id, isTemplate: value.id === "template" }).toEqual({ id: value.id, isTemplate: false })
      }
    }
  })
})

describe("template: both adapter shapes are documented in it", () => {
  test("the header explains the official-API and web-bridge shapes", () => {
    const body = readFileSync(new URL("../src/adapters/_template.mjs", import.meta.url), "utf8")
    expect(body).toContain("bridge: false")
    expect(body).toContain("bridge: true")
    // The bridge shape a copy-paster needs is shown, not just named.
    expect(body).toContain("async chat(account, body, ctx)")
    expect(body).toContain("sseErrorResponse")
  })
})
