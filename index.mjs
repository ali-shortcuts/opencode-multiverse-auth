import { defineProvider } from "./src/registry.mjs"
import { infinallAdapter } from "./src/adapters/infinall.mjs"
import { arenaAdapter } from "./src/adapters/arena.mjs"
import { arenaApiAdapter, ARENA_API_BASE } from "./src/adapters/arena-api.mjs"
import { g4fFreeAdapter } from "./src/adapters/g4f-free.mjs"
import { g4fGroqAdapter } from "./src/adapters/g4f-groq.mjs"
import { g4fAdapter } from "./src/adapters/g4f.mjs"
import { openrouterAdapter } from "./src/adapters/openrouter.mjs"
import { askaiAdapter } from "./src/adapters/askai.mjs"
import { askaiApiAdapter } from "./src/adapters/askai-api.mjs"
import { duckaiAdapter } from "./src/adapters/duckai.mjs"
import { gemmaOpenrouterAdapter } from "./src/adapters/gemma-openrouter.mjs"
import { t3ChatAdapter } from "./src/adapters/t3-chat.mjs"

import * as url from "./src/core/url.mjs"
import * as headers from "./src/core/headers.mjs"
import * as http from "./src/core/http.mjs"
import * as cache from "./src/core/cache.mjs"
import * as models from "./src/core/models.mjs"
import * as usage from "./src/core/usage.mjs"
import * as errors from "./src/core/errors.mjs"
import * as log from "./src/core/log.mjs"
import * as sse from "./src/core/sse.mjs"
import * as session from "./src/core/session.mjs"
import * as tools from "./src/core/tools.mjs"
import * as uuid7 from "./src/core/uuid7.mjs"
import { probeContract } from "./src/core/probe.mjs"
import { diagnose } from "./src/core/supervisor.mjs"
import * as quota from "./src/core/quota.mjs"
import * as selftest from "./src/core/selftest.mjs"
import { buildInfo, banner } from "./src/core/version.mjs"
import * as pkce from "./src/auth/pkce.mjs"
import * as callbackServer from "./src/auth/callback-server.mjs"
import * as auth from "./src/auth/index.mjs"
import * as authHost from "./src/auth/host.mjs"
import * as authOrchestrator from "./src/auth/orchestrator.mjs"

export const InfinallAuthPlugin = defineProvider(infinallAdapter)

export const ArenaAuthPlugin = defineProvider(arenaAdapter)

const officialArena = defineProvider(arenaApiAdapter)
export const ArenaApiPlugin = (input, opts) => officialArena(input, {
  ...opts,
  // An API key may never be sent to an options-supplied origin or path.
  apiBase: ARENA_API_BASE, providerId: arenaApiAdapter.id,
  modelsPath: "/models", chatPath: "/chat/completions", vault: false
})

export const G4FFreePlugin = defineProvider(g4fFreeAdapter)
export const G4FGroqPlugin = defineProvider(g4fGroqAdapter)
export const G4FPlugin = defineProvider(g4fAdapter)
export const OpenRouterPlugin = defineProvider(openrouterAdapter)
export const AskAIPlugin = defineProvider(askaiAdapter)
export const AskAIApiPlugin = defineProvider(askaiApiAdapter)
export const DuckAIPlugin = defineProvider(duckaiAdapter)
export const GemmaOpenRouterPlugin = defineProvider(gemmaOpenrouterAdapter)
export const T3ChatPlugin = defineProvider(t3ChatAdapter)

// _internal is a plain object, never a function, so hosts do not mistake
// it for a plugin. Helper functions live only here.
export const _internal = {
  defineProvider,
  infinallAdapter,
  arenaAdapter,
  g4fFreeAdapter,
  g4fGroqAdapter,
  g4fAdapter,
  openrouterAdapter,
  askaiAdapter,
  askaiApiAdapter,
  duckaiAdapter,
  gemmaOpenrouterAdapter,
  t3ChatAdapter,
  probeContract,
  diagnose,
  buildInfo,
  banner,
  selftest,
  pkce,
  callbackServer,
  auth,
  authHost,
  authOrchestrator,
  // Named namespaces are preferred; keep legacy flat names compatible.
  quota, url, headers, http, cache, models, usage, errors, log, sse, session, tools, uuid7,
  ...quota,
  ...url,
  ...headers,
  ...http,
  ...cache,
  ...models,
  ...usage,
  ...errors,
  ...log,
  ...sse,
  ...session,
  ...tools,
  ...uuid7
}
