// opencode.mjs
//
// The package's OpenCode 1.x / magpie plugins, as those hosts load them: the
// plugin functions and nothing else. OpenCode 1.x refuses a package whose
// exports include anything but plugins, so `_internal` and every helper
// live in index.mjs and are imported from there by tests and tooling.
// OpenCode 2.x loads opencode2.mjs, which runs these.
export {
  InfinallAuthPlugin,
  ArenaAuthPlugin,
  ArenaApiPlugin,
  G4FFreePlugin,
  G4FGroqPlugin,
  G4FPlugin,
  OpenRouterPlugin,
  AskAIPlugin,
  AskAIApiPlugin,
  DuckAIPlugin,
  GemmaOpenRouterPlugin,
  T3ChatPlugin
} from "./index.mjs"
