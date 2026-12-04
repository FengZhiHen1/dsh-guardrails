// Production front-door bridge (Issue #6 stage 2).
//
// The native pilot registry runs FIRST for the Terraform/Pulumi programs. A
// declarative (or delegated) HIT is replayed as the exact operation facts the
// legacy handler would emit. Every other form — dynamic operands, unmodeled
// flags, previews, `--` end-of-options, or no match — returns null so the caller
// falls back to commands-remote (which stays authoritative for those forms).
//
// The registry never authorises and never executes: it only returns structured
// facts. This bridge preserves the legacy handler's exact semantics for every
// non-hit argv by deferring to it instead of reinterpreting the form.

import { createPilotRegistry } from './index.js'
import type { Dialect, ExecutionDomain, NativeFact } from './types.js'

const PILOT_PROGRAMS = new Set(['terraform', 'pulumi'])

// One registry instance for the process; packs are validated at load.
const pilotRegistry = createPilotRegistry()

export interface PilotMatchInput {
  program: string
  args: readonly (string | null)[]
  dialect?: string
  domain?: string
  context?: Readonly<Record<string, unknown>>
  origin?: Readonly<Record<string, unknown>>
  condition?: string
}

/** The operation facts when the native registry recognises the program's command,
 * or null when the caller must fall back to the legacy handler. */
export function matchPilotCommand(input: PilotMatchInput): readonly NativeFact[] | null {
  const program = input.program.toLowerCase()
  if (!PILOT_PROGRAMS.has(program)) return null
  // `--` ends option parsing with provider-specific semantics the declarative
  // matcher does not model (the legacy operand collectors treat a bare `--`
  // differently: `collectNames` rejects it, terraform's filter keeps going).
  // It is a complex form, so it stays with the legacy handler — this keeps the
  // emitted facts identical on both paths.
  if (input.args.includes('--')) return null
  const outcome = pilotRegistry.match({
    program,
    args: input.args,
    dialect: input.dialect as Dialect | undefined,
    domain: input.domain as ExecutionDomain | undefined,
    context: input.context,
    origin: input.origin,
    condition: input.condition,
  })
  return outcome.status === 'hit' ? outcome.facts : null
}
