#!/usr/bin/env node
// examples/smoke.mjs
//
// The smallest thing that proves the package works, with no account and no
// network: load the plugins the way OpenCode 1.x does, run their config
// hook, and print the provider, models, sign-in methods and actions each one
// registers. If your install is broken this fails loudly; if it prints a block for each provider, the package is wired up correctly.
//
//   node examples/smoke.mjs      (or: bun examples/smoke.mjs)

const mod = await import("../opencode.mjs")

for (const [name, plugin] of Object.entries(mod)) {
  const live = await plugin({})
  const hooks = live.hooks ?? live

  // config() fills in the provider block itself; it needs the shape OpenCode
  // passes, not a bare array.
  const config = { provider: {} }
  await hooks.config?.(config)

  const [id, provider] = Object.entries(config.provider)[0] ?? ["?", {}]
  const models = await hooks.provider?.models?.(provider, {})

  // models() returns a catalogue keyed by model id, or the adapter's fallback
  // map before sign-in.
  const ids = models && typeof models === "object" ? Object.keys(models) : []

  console.log(`\n${name}`)
  console.log(`  provider      ${provider.name ?? "?"}  id=${id}  npm=${provider.npm ?? "?"}`)
  console.log(`  models        ${ids.length ? ids.join(", ") : "none until sign-in"}`)
  console.log(`  sign-in       ${(hooks.auth?.methods ?? []).map((m) => m.label).join(" | ") || "none"}`)
  console.log(`  actions       ${(hooks.auth?.actions ?? []).map((a) => a.label).join(" | ") || "none"}`)
  const advertisesAttachments = ids.some((key) => models[key]?.attachment)
  console.log(`  attachments   ${advertisesAttachments ? "advertised" : "not advertised"}`)
}

console.log("\nPackage loads. Next: magpie plugin add opencode-multiverse-auth")
