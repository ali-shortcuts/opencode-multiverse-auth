import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { ArenaAuthPlugin, _internal } from "../index.mjs"
import { arenaAdapter } from "../src/adapters/arena.mjs"

const BASE = "https://arena.test"

// The REAL wire shape of GET /nextjs-api/model-catalog: a bare JSON array
// of sections (see lmarena-bridge src/main.py _refresh_public_model_catalog
// and its test). This fixture is that shape verbatim (chat models use real
// UUIDs from the Bridge's saved catalogue); the hidden, search-only,
// image-only and incomplete-section entries prove the parser skips what the
// site's chat picker would not offer.
const sectionsFixture = JSON.parse(
  readFileSync(new URL("./fixtures/arena-catalogue-sections.json", import.meta.url), "utf8")
)

const flatFixture = JSON.parse(
  readFileSync(new URL("./fixtures/arena-catalogue.json", import.meta.url), "utf8")
)

// The 18 chat-arena models of the fallback, by UUID (Bridge models.json,
// snapshot 2026-12-02), in leaderboard order.
const EIGHTEEN_IDS = [
  "01a141d8-c8f9-710a-bdf4-983605ae330c",
  "01a0681c-b561-76b6-b338-a44ff0cff460",
  "01a0dc86-c4b7-7c3e-812f-891aba9574d1",
  "01a03a3b-64e3-790c-bdba-bd0e1c04b0f5",
  "01a0c5d1-9000-71c6-9c2c-b1b958c71006",
  "01a0ca93-91d0-7bb4-843e-02dc64ca64f6",
  "01a01326-36b7-7b0d-8af1-ccba21cf001f",
  "01a117ba-842b-76c6-bffb-9ca7bc4a6e45",
  "01a0e982-1984-7919-9dec-0fef46824d29",
  "01a14c4a-9269-761f-843d-f047a26d1d6c",
  "01a14ae7-0d76-74af-80ac-33cf2b2322aa",
  "01a17964-d631-70ad-99d5-54f60ed1b6cd",
  "019ff69d-0234-7d00-a218-8fefcc9b7a9d",
  "019f722d-f655-7a00-8eb3-24d9be72a104",
  "019f7cb6-9dc5-70ef-aadb-e1287c3384e3",
  "019b24bb-5caf-71c3-b854-37d0c7086f21",
  "01a1c1ad-c7fd-71bb-ae40-b95422e61018",
  "01a063c1-adb1-73e2-9c02-10b6e7cfb1eb"
]

function sseResponse(lines) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join("\n") + "\n\n"))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  })
}

function installArenaStub({ captures = [], catalogue = sectionsFixture } = {}) {
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const record = {
      path: url.pathname,
      method: init.method || "GET",
      headers: init.headers ? new Headers(init.headers) : new Headers(),
      body: init.body
    }
    captures.push(record)

    if (url.pathname.endsWith("/nextjs-api/model-catalog")) {
      return new Response(JSON.stringify(catalogue), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    }

    if (url.pathname.endsWith("/nextjs-api/stream/create-evaluation")) {
      return sseResponse([
        'a0:"Hello from Arena"',
        'ad:{"finishReason":"stop"}'
      ])
    }

    throw new Error(`unexpected fetch ${init.method || "GET"} ${url.pathname}`)
  }
  return () => {
    globalThis.fetch = original
  }
}

// The catalogue prefetch runs fire-and-forget after sign-in; poll the
// provider's model list until the live marker shows up (or time out).
async function waitForLiveModels(hooks, auth, marker, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const models = await hooks.provider.models({}, { auth })
    if (models[marker]) return models
    if (Date.now() > deadline) return models
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe("arena model auto-detection", () => {
  test("mapModels parses the real sectioned wire shape", () => {
    const models = arenaAdapter.mapModels(sectionsFixture, arenaAdapter.modelDefaults)

    // Exactly the chat-section models: ranked, unranked, the one that
    // appears in both the text and the search sections (deduped), and the
    // synthetic live-only marker (proves the list came from the fetch,
    // not the fallback, in the end-to-end test below).
    expect(Object.keys(models).sort()).toEqual(
      [
        "01a141d8-c8f9-710a-bdf4-983605ae330c",
        "01a0e982-1984-7919-9dec-0fef46824d29",
        "01a0ca93-91d0-7bb4-843e-02dc64ca64f6",
        "019ff69d-0234-7d00-a218-8fefcc9b7a9d",
        "11111111-aaaa-2222-bbbb-333333333333"
      ].sort()
    )
    expect(models["01a141d8-c8f9-710a-bdf4-983605ae330c"].name).toBe("gemini-4-argon-high")
    expect(models["01a141d8-c8f9-710a-bdf4-983605ae330c"].reasoning).toBe(true)
    // displayName differs from publicName: name is the display name,
    // publicName stays as the alias.
    expect(models["019ff69d-0234-7d00-a218-8fefcc9b7a9d"].name).toBe("grok-4.6-medium")
    expect(models["019ff69d-0234-7d00-a218-8fefcc9b7a9d"].alias).toBe("grok-4.6")
    // The unranked chat model (rank null) is still a chat model.
    expect(models["01a0e982-1984-7919-9dec-0fef46824d29"].name).toBe("claude-sonnet-5-5-high")
    // The hidden model, the search-only model, the image-only model and
    // the model from the incomplete section are all out.
    expect(models["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]).toBeUndefined()
    expect(models["bbbbbbbb-cccc-dddd-eeee-ffffffffffff"]).toBeUndefined()
    expect(models["cccccccc-dddd-eeee-ffff-000000000000"]).toBeUndefined()
    expect(models["dddddddd-eeee-ffff-0000-111111111111"]).toBeUndefined()
  })

  test("mapModels still handles the flat merged shape", () => {
    const models = arenaAdapter.mapModels(flatFixture, arenaAdapter.modelDefaults)
    // The chat model survives, with its public name as an alias.
    expect(models["11111111-2222-3333-4444-555555555555"]).toBeDefined()
    expect(models["11111111-2222-3333-4444-555555555555"].alias).toBe("fake-model-high")
    // The image specialist (chat rank past the sentinel) is excluded.
    expect(models["66666666-7777-8888-9999-000000000000"]).toBeUndefined()
    // The hidden model (userSelectable false) is excluded.
    expect(models["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"]).toBeUndefined()
  })

  test("the fallback lists all 18 chat models plus arena-direct", () => {
    const fallback = arenaAdapter.fallbackModels
    expect(Object.keys(fallback).sort()).toEqual(["arena-direct", ...EIGHTEEN_IDS].sort())
    expect(fallback["arena-direct"].name).toBe("Arena Direct Chat (auto pick)")
    expect(fallback["01a141d8-c8f9-710a-bdf4-983605ae330c"].name).toBe("gemini-4-argon-high")
    expect(fallback["01a03a3b-64e3-790c-bdba-bd0e1c04b0f5"].name).toBe("glm-5.3-flash")
    expect(fallback["01a03a3b-64e3-790c-bdba-bd0e1c04b0f5"].alias).toBe("anonymous-0825")
    expect(fallback["019ff69d-0234-7d00-a218-8fefcc9b7a9d"].name).toBe("grok-4.6-medium")
    expect(fallback["019ff69d-0234-7d00-a218-8fefcc9b7a9d"].alias).toBe("grok-4.6")
    // The reasoning flags follow the same display-name suffix rule as
    // mapModels, so they cannot drift from the parser.
    for (const [id, entry] of Object.entries(fallback)) {
      if (id === "arena-direct") continue
      expect(entry.reasoning).toBe(/-(high|medium|low|xhigh)$/i.test(entry.name))
      expect(entry.id).toBe(id)
      expect(entry.alias).toBeTruthy()
    }
  })

  test("live prefetch end-to-end: the sectioned catalogue lists the chat models", async () => {
    const restore = installArenaStub({ catalogue: sectionsFixture })
    try {
      const auth = { type: "api", key: "base64-cookie-value-for-models-test" }
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      await hooks.auth.loader(async () => auth)

      const models = await waitForLiveModels(
        hooks,
        auth,
        "11111111-aaaa-2222-bbbb-333333333333"
      )
      for (const id of [
        "01a141d8-c8f9-710a-bdf4-983605ae330c",
        "01a0e982-1984-7919-9dec-0fef46824d29",
        "01a0ca93-91d0-7bb4-843e-02dc64ca64f6",
        "019ff69d-0234-7d00-a218-8fefcc9b7a9d",
        "11111111-aaaa-2222-bbbb-333333333333"
      ]) {
        expect(models[id]).toBeDefined()
      }
      expect(models["bbbbbbbb-cccc-dddd-eeee-ffffffffffff"]).toBeUndefined()
      expect(models["cccccccc-dddd-eeee-ffff-000000000000"]).toBeUndefined()
      // The old single-model fallback is gone once the live list lands.
      expect(models["arena-direct"]).toBeUndefined()
    } finally {
      restore()
    }
  })

  test("a failed catalogue fetch keeps the 19-entry fallback", async () => {
    const restore = installArenaStub({ catalogue: [] })
    try {
      const auth = { type: "api", key: "base64-cookie-value-for-fallback-test" }
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      await hooks.auth.loader(async () => auth)

      // Give the fire-and-forget prefetch a moment to fail, then ask.
      await new Promise((resolve) => setTimeout(resolve, 200))
      const models = await hooks.provider.models({}, { auth })
      expect(Object.keys(models).sort()).toEqual(["arena-direct", ...EIGHTEEN_IDS].sort())
    } finally {
      restore()
    }
  })

  test("chat resolves a fallback model by publicName when the catalogue is empty", async () => {
    const captures = []
    const restore = installArenaStub({ captures, catalogue: [] })
    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-chat-fallback-test"
      }))
      await new Promise((resolve) => setTimeout(resolve, 200))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "grok-4.6",
          messages: [{ role: "user", content: "hi" }]
        })
      })
      expect(res.status).toBe(200)
      const chat = captures.find((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      expect(chat).toBeDefined()
      expect(JSON.parse(chat.body).modelAId).toBe("019ff69d-0234-7d00-a218-8fefcc9b7a9d")
    } finally {
      restore()
    }
  })

  test("arena-direct with an empty catalogue uses the first bundled chat model", async () => {
    const captures = []
    const restore = installArenaStub({ captures, catalogue: [] })
    try {
      const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, allowMissingRecaptcha: true })
      const loaded = await hooks.auth.loader(async () => ({
        type: "api",
        key: "base64-cookie-value-for-direct-fallback-test"
      }))
      await new Promise((resolve) => setTimeout(resolve, 200))

      const res = await loaded.fetch(`${BASE}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "arena-direct",
          messages: [{ role: "user", content: "hi" }]
        })
      })
      expect(res.status).toBe(200)
      await res.text()
      const chat = captures.find((c) => c.path.endsWith("/nextjs-api/stream/create-evaluation"))
      expect(JSON.parse(chat.body).modelAId).toBe(EIGHTEEN_IDS[0])
    } finally {
      restore()
    }
  })
})

const CODING_CHAT = "00000000-0000-4000-8000-000000000010"
const CODING_ONLY = "00000000-0000-4000-8000-000000000011"
const AGENT_CHAT = "00000000-0000-4000-8000-000000000012"
const OTHER_CHAT = "00000000-0000-4000-8000-000000000013"
const AGENT_ONLY = "00000000-0000-4000-8000-000000000014"
const modeModels = [
  { arena: "text", models: [
    { id: OTHER_CHAT, publicName: "agent-looking-name-but-chat-only" },
    { id: CODING_CHAT, publicName: "listed-coding-chat" },
    { id: AGENT_CHAT, publicName: "listed-agent-chat" }
  ] },
  { arena: "code", complete: true, models: [{ id: CODING_CHAT }, { id: CODING_ONLY }] },
  { arena: "agent-mode", complete: true, models: [{ id: AGENT_CHAT }, { id: AGENT_ONLY }] },
  { arena: "webdev", models: [{ id: OTHER_CHAT }] }
]

test("Arena reports explicit mode membership and the Coding picker lists only Direct Chat-compatible members", async () => {
  const captures = []
  const restore = installArenaStub({ captures, catalogue: modeModels })
  try {
    const auth = { type: "api", key: "base64-cookie-for-mode-catalogue" }
    const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, arenaModelScope: "coding", allowMissingRecaptcha: true, vault: false })
    const loaded = await hooks.auth.loader(async () => auth)
    const result = await hooks.auth.action("arena-mode-models", async () => auth)
    expect(result.ok).toBe(true)
    expect(result.modes.coding.sections).toEqual(["code"])
    expect(result.modes.agent.sections).toEqual(["agent-mode"])
    expect(result.modes.coding.models.map(({ id, directChat }) => [id, directChat])).toEqual([[CODING_CHAT, true], [CODING_ONLY, false]])
    expect(result.modes.agent.models.map(({ id, directChat }) => [id, directChat])).toEqual([[AGENT_CHAT, true], [AGENT_ONLY, false]])
    expect(Object.keys(await hooks.provider.models({}, { auth }))).toEqual([CODING_CHAT])
    expect((await (await loaded.fetch(`${BASE}/models`)).json()).data.map(({ id }) => id)).toEqual([CODING_CHAT])
    const chat = (model) => loaded.fetch(`${BASE}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] })
    })
    expect((await chat(CODING_ONLY)).status).toBe(400)
    expect((await chat(AGENT_CHAT)).status).toBe(400)
    expect((await (await chat("arena-direct")).text())).toContain("Hello from Arena")
    const sent = captures.filter((record) => record.path.endsWith("/create-evaluation"))
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0].body)).toMatchObject({ modelAId: CODING_CHAT, modality: "text" })
  } finally {
    restore()
  }
})

test("Arena does not infer Agent membership from a model name or the bundled fallback", async () => {
  const restore = installArenaStub({ catalogue: [modeModels[0], modeModels[1], modeModels[3]] })
  try {
    const auth = { type: "api", key: "base64-cookie-for-no-agent-section" }
    const hooks = await ArenaAuthPlugin({}, { apiBase: BASE, arenaModelScope: "agent", vault: false })
    const modes = await hooks.auth.action("arena-mode-models", async () => auth)
    expect(modes.message).toContain("Agent not listed")
    expect(modes.modes.agent).toEqual({ sections: [], models: [] })
    expect(await hooks.provider.models({ models: arenaAdapter.fallbackModels }, { auth })).toEqual({})
  } finally {
    restore()
  }
})
