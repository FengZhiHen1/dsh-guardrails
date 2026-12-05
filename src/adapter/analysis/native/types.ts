// Native rule-pack contract (Issue #6): the stable interfaces a guardrails
// *rule pack* uses to describe how a tool is recognised and what structured
// facts it produces. The pack only returns facts; the single decision point in
// src/core/decision.ts still owns every allow/confirm/deny outcome.
//
// Three responsibilities are kept on three distinct types and never mixed:
//   - command-recognition rules (`CommandRule`): declarative, JSON-serialisable
//     matching over an argv vector — program + literal subcommand path +
//     restricted argument roles/conditions. They only recognise a command and
//     emit a structured operation fact template.
//   - semantic analyzers (`SemanticAnalyzer` / `Handler`): trusted TypeScript
//     code for the parsing a declarative rule cannot express (dynamic operands,
//     scope computation). They only return structured facts/findings.
//   - policy rules (`PolicyRule`): a declaration that named core decision rules
//     consume this pack's facts. The registry validates the references but never
//     evaluates policy — the single decision point in src/core/decision.ts owns
//     every allow/confirm/deny outcome.
//
// Nothing in this contract can authorise an action or call an execution tool:
// recognition and handlers are pure functions that return data, and the fact
// shape has no decision/effect/allow field. A rule cannot widen or disable a
// guardrail by construction.

// The normalised operation target is owned by the core decision layer; reusing
// this type keeps a single domain model instead of a parallel one (#10 contract).
import type { OperationTarget } from '../../../core/decision.js'

/** Execution dialect an argv vector was produced in. */
export type Dialect = 'posix' | 'powershell' | 'cmd' | 'unknown'

/** Coarse execution domain, mirroring `context.domain` in the analysis contract. */
export type ExecutionDomain = 'host' | 'wsl' | 'ssh' | 'container' | 'remote' | 'unknown'

/** Rule responsibility discriminator. */
export type RuleCategory = 'command-recognition' | 'semantic-analyzer' | 'policy'

/** Stable identifier format `<pack>.<rule>`: lowercase, dot-separated parts. */
const STABLE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/

/** True when `value` is a well-formed stable rule id (`<pack>.<rule>`). */
export function isStableId(value: unknown): value is string {
  return typeof value === 'string' && STABLE_ID.test(value)
}

/** Raised by the loader/registry for any rule that fails structural validation.
 * Illegal rules fail loudly (never silently skipped) so a bad pack cannot load. */
export class RuleValidationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'RuleValidationError'
    this.code = code
  }
}

/**
 * One structured operation fact submitted by a rule or handler. Mirrors the
 * analysis `env.operation` fact (action/target/recursive/preview/condition plus
 * optional details) and is deliberately free of any decision field.
 */
export interface NativeFact {
  readonly action: string
  readonly target: OperationTarget
  readonly recursive: boolean | 'unknown'
  readonly preview: boolean
  readonly condition: string
  readonly domain?: ExecutionDomain
  readonly origin?: Readonly<Record<string, unknown>>
  readonly details?: Readonly<Record<string, unknown>>
}

/** One structured risk finding (the `env.candidate` shape), never a decision. */
export interface NativeFinding {
  readonly kind: string
  readonly reason: string
  readonly knownScope?: readonly string[]
}

/** Flag families a declarative matcher may skip while walking argv. */
export interface FlagTable {
  readonly valueFlags?: readonly string[]
  readonly boolFlags?: readonly string[]
}

/** Bounded condition vocabulary: skip/follow flags and detect a preview probe.
 * `skipAssigned` skips any leading token of the form `-x=y` (terraform style). */
export interface GlobalFlagTable extends FlagTable {
  readonly skipAssigned?: boolean
}

/**
 * Declarative match spec — the JSON-serialisable core of a command rule. It has
 * no program/dialect (those live on the rule) and no arbitrary code, regex,
 * network or unbounded matching. Every field is a finite, checked literal.
 */
export interface DeclarativeMatchSpec {
  /** Ordered literal subcommand tokens after the program (e.g. ['state', 'rm']). */
  readonly subcommands: readonly string[]
  /** Compare flags case-insensitively (POSIX tools that fold case; default false). */
  readonly caseInsensitiveFlags?: boolean
  /** Compare subcommand tokens case-insensitively (default false). */
  readonly caseInsensitiveTokens?: boolean
  /** Known options that may precede the subcommand path. */
  readonly globalFlags?: GlobalFlagTable
  /** Known options recognised while collecting operands after the path. */
  readonly operandFlags?: FlagTable
  /** Any of these tokens (or their `--flag=` forms) makes the line a pure preview. */
  readonly previewFlags?: readonly string[]
  /** At least one of these flags must be present or the rule does not apply. */
  readonly requireAnyFlags?: readonly string[]
  /** When true (default), a dynamic operand defers to the code handler. */
  readonly literalOnly?: boolean
}

/** How a matched rule turns literal operands into the remote scope string. */
export type ScopeSpec =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'operands'; readonly prefix: string; readonly separator: string; readonly fallback?: string }
  | { readonly kind: 'firstOperand'; readonly prefix: string; readonly fallback: string }

/** Fact template for a declarative rule; the scope is filled from the operands. */
export interface DeclarativeFactSpec {
  readonly action: string
  readonly targetReason: string
  readonly provider: string
  readonly scope: ScopeSpec
  readonly recursive?: boolean | 'unknown'
}

/** A command-recognition rule: declarative argv matching plus fact template. */
export interface CommandRule {
  readonly category: 'command-recognition'
  readonly id: string
  readonly description: string
  readonly program: string
  readonly dialect: readonly Dialect[]
  readonly match: DeclarativeMatchSpec
  readonly emit: DeclarativeFactSpec
}

/** Request envelope handed to a handler; preserves argv, dialect, domain, origin
 * and condition so a handler never needs to re-derive them. */
export interface HandlerInput {
  readonly program: string
  readonly args: readonly (string | null)[]
  readonly dialect: Dialect
  readonly domain: ExecutionDomain
  readonly context: Readonly<Record<string, unknown>>
  readonly origin: Readonly<Record<string, unknown>>
  readonly condition: string
}

/** Structured output of a handler: facts and (optionally) risk findings only. */
export interface HandlerResult {
  readonly facts: readonly NativeFact[]
  readonly findings: readonly NativeFinding[]
}

/** A trusted semantic analyzer: pure function from argv to structured evidence. */
export type Handler = (input: HandlerInput) => HandlerResult

/** A code handler registered for the parsing a declarative rule cannot express. */
export interface SemanticAnalyzer {
  readonly category: 'semantic-analyzer'
  readonly id: string
  readonly description: string
  readonly program: string
  readonly analyze: Handler
}

/** A policy binding: declares which core rules consume this pack's facts.
 * Never evaluated here — src/core/decision.ts is the single decision point. */
export interface PolicyRule {
  readonly category: 'policy'
  readonly id: string
  readonly description: string
  /** IDs of this pack's command rules / analyzers whose facts are consumed. */
  readonly appliesTo: readonly string[]
  /** Core decision rule IDs; declared for traceability, not evaluated. */
  readonly coreRuleIds: readonly string[]
}

/** One pack: a named, uniquely-identified bundle of the three rule kinds. */
export interface Pack {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly rules: readonly CommandRule[]
  readonly analyzers?: readonly SemanticAnalyzer[]
  readonly policies?: readonly PolicyRule[]
}

/** Input to `NativeRegistry.match`/`collect`. */
export interface MatchInput {
  readonly program: string
  readonly args: readonly (string | null)[]
  readonly dialect?: Dialect
  readonly domain?: ExecutionDomain
  readonly context?: Readonly<Record<string, unknown>>
  readonly origin?: Readonly<Record<string, unknown>>
  readonly condition?: string
}

/**
 * Match outcome. The status names the four accepted semantics explicitly:
 *   - hit               recognised and produced structured evidence
 *   - preview           recognised as a pure preview/help probe (no fact)
 *   - recognized-no-risk recognised but with no destructive scope (usage error)
 *   - deferred          needs the code handler (dynamic operand / complex scope)
 *   - unmodeled         the tool is known but this form is not modeled
 *   - no-match          this pack has nothing for the program
 */
export type MatchOutcome =
  | {
      readonly status: 'hit'
      readonly ruleId: string
      readonly facts: readonly NativeFact[]
      readonly findings: readonly NativeFinding[]
    }
  | { readonly status: 'preview'; readonly ruleId: string }
  | { readonly status: 'recognized-no-risk'; readonly ruleId: string }
  | { readonly status: 'deferred'; readonly ruleId: string; readonly reason: string }
  | { readonly status: 'unmodeled'; readonly reason: string }
  | { readonly status: 'no-match' }
