import { defineBrowserProvider } from "./src/browser/provider.mjs"
import { SITES } from "./src/browser/sites.mjs"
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
import * as quota from "./src/core/quota.mjs"
import { buildInfo, banner } from "./src/core/version.mjs"

export const InfinallAuthPlugin = defineBrowserProvider("infinall")
export const ArenaAuthPlugin = defineBrowserProvider("arena")
export const G4FPlugin = defineBrowserProvider("g4f")
export const AskAIPlugin = defineBrowserProvider("askai")
export const DuckAIPlugin = defineBrowserProvider("duckai")
export const GemmaPlugin = defineBrowserProvider("gemma")
export const T3ChatPlugin = defineBrowserProvider("t3-chat")

// Not part of the host-facing plugin surface. Pure utility compatibility only.
export const _internal = {
  SITES, defineBrowserProvider, buildInfo, banner,
  quota, url, headers, http, cache, models, usage, errors, log, sse, session, tools, uuid7,
  ...quota, ...url, ...headers, ...http, ...cache, ...models, ...usage, ...errors,
  ...log, ...sse, ...session, ...tools, ...uuid7
}
