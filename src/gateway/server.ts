/**
 * Public TypeScript gateway surface.
 *
 * HTTP serving remains host-owned in this release; this entry exposes the
 * dependency-free model registry used by gateway integrations without creating
 * a second provider or transport implementation.
 */
export { ModelRegistry } from "../registry/model-registry.js";
export type {
  ModelRegistryOptions,
  LaneHealthError
} from "../registry/model-registry.js";
