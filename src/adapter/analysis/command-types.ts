// Shared structural types for the command-catalog dispatch layer.
//
// These types describe the dynamic boundary between the analyzer (index.ts),
// the shell/program providers and the two command catalogs (commands.ts,
// commands-remote.ts). They add no runtime code and change no behavior; they
// only name the argv/option/env shapes the catalogs already pass around.
//
// argv is `(string | null)[]`: a parsed word is a string, a dynamically
// resolved word (variable, substitution, expansion) is null. The option bag
// carries the parallel fact channels (`patterns`, `literalOperands`,
// `heredocs`, `pipeline`) plus the execution context and origin; it is kept
// open through an index signature because handlers add ad-hoc fields such as
// `recursive`, `details` and `exactRecursive` when spreading.

/** Normalized argument vector: a parsed word is a string, an unresolved word is null. */
export type Argv = (string | null)[]

/** One positional operand plus its 0-based slot in the argv, and an optional
 * archive base directory (tar keeps the `-C` directory alongside each member). */
export interface Operand {
  value: string | null
  index: number
  base?: string | null
}

/** Execution target context carried by every unit and fact (structural). */
export interface CommandContext {
  [key: string]: unknown
  domain?: string
  cwd?: string
  platform?: string
  distribution?: string
  user?: string
}

/** Options/fact payload threaded through the catalogs (structural). */
export interface CommandOptions {
  [key: string]: unknown
  context: CommandContext
  origin?: unknown
  condition?: string
  powershell?: boolean
  patterns?: boolean[]
  literalOperands?: boolean[]
  heredocs?: { operator: string; body: string }[]
  pipeline?: { index: number; source: string | null }
}

/** One unit as seen by the command resolver: the queued frame fields plus the
 * optional emit payload merged in by the caller (`{ ...unit, ...options }`). */
export interface ResolveUnit extends CommandOptions {
  language?: string
  cmdDialect?: boolean
}

/** Environment handed to the resolver (structural analyzer boundary). */
export interface CommandEnv {
  gap(kind: string, origin?: unknown): void
  operation(action: string, target: unknown, options?: Record<string, unknown>): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown, origin?: unknown): void
  child(input: unknown): void
}

/** A remote catalog handler: argv plus options and env, returns whether it
 * emitted (the caller maps `=== true` to its own control flow). */
export type RemoteHandler = (args: Argv, options: CommandOptions, env: CommandEnv) => unknown
