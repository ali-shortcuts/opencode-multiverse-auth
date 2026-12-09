// The legacy OpenCode 2.x adapter is the canonical runtime implementation.
// Keep this TypeScript build entry as a thin compatibility surface until the
// TypeScript lane implementation is complete; do not duplicate provider state.
// @ts-ignore The legacy ESM entry intentionally has no TypeScript declarations.
import runtime from "../opencode2.mjs";

export const id = runtime.id;
export const setup = runtime.setup;
export default runtime;
