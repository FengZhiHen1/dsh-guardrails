// Public surface of the native rule-pack infrastructure (Issue #6 stage 1).
//
// This module is additive: it is not imported by analysis/index.ts, so the
// production dispatcher is unchanged. Tests and future wiring build a registry
// from the pilot packs with `createPilotRegistry()`.

export * from './types.js'
export * from './declarative.js'
export * from './registry.js'
export { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
export { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

import { NativeRegistry } from './registry.js'
import { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
import { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

/** Build a registry with the Terraform and Pulumi pilot packs registered,
 * including their code handlers. Standalone: not wired into production. */
export function createPilotRegistry(): NativeRegistry {
  return new NativeRegistry({
    packs: [
      { ...terraformPack, analyzers: [createTerraformAnalyzer()] },
      { ...pulumiPack, analyzers: [createPulumiAnalyzer()] },
    ],
  })
}
