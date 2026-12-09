/**
 * Dynamic import helper for optional peer dependencies (quickjs-emscripten,
 * playwright-core, cycletls, wreq-js). Never throws: returns null when the
 * package is not installed so lanes fail closed with a clear error message
 * instead of crashing the plugin host.
 */
export async function importOptional<T = unknown>(name: string): Promise<T | null> {
  try {
    const mod: unknown = await import(/* @vite-ignore */ name);
    return mod as T;
  } catch {
    return null;
  }
}
