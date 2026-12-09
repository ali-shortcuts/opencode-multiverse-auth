// Offline package registration check. Does not launch a browser or connect.
import * as plugins from "../opencode.mjs"
for (const [name, plugin] of Object.entries(plugins)) {
  const hooks = await plugin({})
  try {
    const cfg = {}
    await hooks.config(cfg)
    console.log(`${name}: id=${hooks.auth.provider}, auth=${hooks.auth.methods[0].type}, methods=${hooks.auth.methods.length}, initial-models=${Object.keys(cfg.provider[hooks.auth.provider].models).length}; live chat not verified`)
  } finally { await hooks.dispose() }
}
