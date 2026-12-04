// Public surface of the native rule-pack infrastructure (Issue #6).
//
// Stage 1 built the registry and pilot packs as additive code. Stage 2 imports
// this module through `./dispatch.js` from commands.ts, where the Terraform and
// Pulumi pilot packs act as the production dispatcher's front door (a hit is
// emitted directly; every other form falls back to commands-remote).

export * from './types.js'
export * from './declarative.js'
export * from './registry.js'
export { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
export { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

import { NativeRegistry } from './registry.js'
import { terraformPack, createTerraformAnalyzer } from './packs/terraform.js'
import { pulumiPack, createPulumiAnalyzer } from './packs/pulumi.js'

/** Build a registry with the Terraform and Pulumi pilot packs registered,
 * including their code handlers. Used by the stage-2 production front door
 * (`dispatch.ts`) and by the equivalence tests. */
export function createPilotRegistry(): NativeRegistry {
  return new NativeRegistry({
    packs: [
      { ...terraformPack, analyzers: [createTerraformAnalyzer()] },
      { ...pulumiPack, analyzers: [createPulumiAnalyzer()] },
    ],
  })
}
