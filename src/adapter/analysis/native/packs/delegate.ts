// Trusted code-handler bridge for the pilot packs. The declarative rules cover
// the simple literal forms; the remaining/complex forms (dynamic operands,
// unenumerated flag combinations, exit paths) are delegated to the EXISTING
// trusted handler in commands-remote.js rather than reimplemented here. This is
// reuse, not a parallel parser: the production module stays the single source of
// truth for those forms.
//
// The bridge only captures the handler's structured output (facts/findings); it
// never turns an outcome into a decision and never calls an execution tool.

import type { HandlerInput, HandlerResult, NativeFact, NativeFinding } from '../types.js'
import { resolveRemoteCommand } from '../../commands-remote.js'

interface CaptureOptions {
  readonly [key: string]: unknown
  readonly context: Readonly<Record<string, unknown>>
  readonly origin: Readonly<Record<string, unknown>>
  readonly condition: string
}

interface CaptureEnv {
  operation(action: string, target: unknown, options?: Record<string, unknown>): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown): void
  gap(kind: string): void
  child(): void
}

/** Run the existing remote handler for `program` and return its structured
 * facts/findings. Domain, origin and condition come from the request envelope. */
export function delegateRemote(program: string, input: HandlerInput): HandlerResult {
  const facts: NativeFact[] = []
  const findings: NativeFinding[] = []
  const options: CaptureOptions = {
    context: { domain: input.domain, ...input.context },
    origin: input.origin,
    condition: input.condition,
  }
  const env: CaptureEnv = {
    operation(action, target, captured: Record<string, unknown> = {}) {
      facts.push({
        action,
        target: target as NativeFact['target'],
        recursive: (captured.recursive as boolean | 'unknown' | undefined) ?? false,
        preview: captured.preview === true,
        condition: (captured.condition as string | undefined) ?? input.condition,
        domain: input.domain,
        origin: input.origin,
        ...(captured.details !== undefined ? { details: captured.details as Readonly<Record<string, unknown>> } : {}),
      })
    },
    candidate(kind, reason, knownScope) {
      findings.push({
        kind: String(kind),
        reason: String(reason),
        ...(Array.isArray(knownScope) ? { knownScope: knownScope.map((value) => String(value)) } : {}),
      })
    },
    gap() {},
    child() {},
  }
  resolveRemoteCommand(program, [...input.args], options, env)
  return { facts, findings }
}
