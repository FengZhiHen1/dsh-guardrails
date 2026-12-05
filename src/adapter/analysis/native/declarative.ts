// Declarative rule format and its runtime-validated loader, plus the bounded
// argv matcher. The format is plain JSON (strings, arrays, finite flags); it is
// validated field-by-field at load time and rejects unknown keys, so a rule
// cannot smuggle in an authorising field or an executable hook. Only literal
// equality/prefix checks are performed — no regex, no evaluation, no network,
// no unbounded scan.
//
// The matcher is pure: it reads a normalised argv vector (string tokens plus
// `null` for a value the shell could not prove) and returns a MatchOutcome.

import {
  RuleValidationError,
  isStableId,
  type CommandRule,
  type DeclarativeFactSpec,
  type DeclarativeMatchSpec,
  type Dialect,
  type FlagTable,
  type GlobalFlagTable,
  type MatchInput,
  type MatchOutcome,
  type NativeFact,
  type ScopeSpec,
  type Pack,
  type PolicyRule,
} from './types.js'

const DIALECTS: readonly Dialect[] = ['posix', 'powershell', 'cmd', 'unknown']

// ---------------------------------------------------------------------------
// Runtime validation helpers
// ---------------------------------------------------------------------------

function fail(path: string, message: string): never {
  throw new RuleValidationError('invalid-rule', `${path}: ${message}`)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readObject(raw: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(raw)) fail(path, 'expected an object')
  return raw
}

function readString(raw: unknown, path: string): string {
  if (typeof raw !== 'string' || raw.length === 0) fail(path, 'expected a non-empty string')
  return raw
}

function readOptionalBoolean(raw: unknown, path: string): boolean | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'boolean') fail(path, 'expected a boolean')
  return raw
}

function readStringArray(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw)) fail(path, 'expected an array of strings')
  return raw.map((entry, index) => readString(entry, `${path}[${index}]`))
}

/** Reject any key not in `allowed` so a pack cannot smuggle extra fields. */
function assertKeys(raw: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, 'unknown field')
  }
}

function readFlagTable(raw: unknown, path: string): FlagTable {
  const table = readObject(raw, path)
  assertKeys(table, ['valueFlags', 'boolFlags'], path)
  return {
    ...(table.valueFlags !== undefined ? { valueFlags: readStringArray(table.valueFlags, `${path}.valueFlags`) } : {}),
    ...(table.boolFlags !== undefined ? { boolFlags: readStringArray(table.boolFlags, `${path}.boolFlags`) } : {}),
  }
}

function readGlobalFlagTable(raw: unknown, path: string): GlobalFlagTable {
  const table = readObject(raw, path)
  assertKeys(table, ['valueFlags', 'boolFlags', 'skipAssigned'], path)
  return {
    ...(table.valueFlags !== undefined ? { valueFlags: readStringArray(table.valueFlags, `${path}.valueFlags`) } : {}),
    ...(table.boolFlags !== undefined ? { boolFlags: readStringArray(table.boolFlags, `${path}.boolFlags`) } : {}),
    ...(table.skipAssigned !== undefined
      ? { skipAssigned: readOptionalBoolean(table.skipAssigned, `${path}.skipAssigned`) }
      : {}),
  }
}

function readMatchSpec(raw: unknown, path: string): DeclarativeMatchSpec {
  const spec = readObject(raw, path)
  assertKeys(
    spec,
    [
      'subcommands',
      'caseInsensitiveFlags',
      'caseInsensitiveTokens',
      'globalFlags',
      'operandFlags',
      'previewFlags',
      'requireAnyFlags',
      'literalOnly',
    ],
    path,
  )
  const subcommands = spec.subcommands === undefined ? [] : readStringArray(spec.subcommands, `${path}.subcommands`)
  return {
    subcommands,
    ...(spec.caseInsensitiveFlags !== undefined
      ? { caseInsensitiveFlags: readOptionalBoolean(spec.caseInsensitiveFlags, `${path}.caseInsensitiveFlags`) }
      : {}),
    ...(spec.caseInsensitiveTokens !== undefined
      ? { caseInsensitiveTokens: readOptionalBoolean(spec.caseInsensitiveTokens, `${path}.caseInsensitiveTokens`) }
      : {}),
    ...(spec.globalFlags !== undefined
      ? { globalFlags: readGlobalFlagTable(spec.globalFlags, `${path}.globalFlags`) }
      : {}),
    ...(spec.operandFlags !== undefined
      ? { operandFlags: readFlagTable(spec.operandFlags, `${path}.operandFlags`) }
      : {}),
    ...(spec.previewFlags !== undefined
      ? { previewFlags: readStringArray(spec.previewFlags, `${path}.previewFlags`) }
      : {}),
    ...(spec.requireAnyFlags !== undefined
      ? { requireAnyFlags: readStringArray(spec.requireAnyFlags, `${path}.requireAnyFlags`) }
      : {}),
    ...(spec.literalOnly !== undefined
      ? { literalOnly: readOptionalBoolean(spec.literalOnly, `${path}.literalOnly`) }
      : {}),
  }
}

function readScopeSpec(raw: unknown, path: string): ScopeSpec {
  const scope = readObject(raw, path)
  const kind = readString(scope.kind, `${path}.kind`)
  if (kind === 'literal') {
    assertKeys(scope, ['kind', 'text'], path)
    return { kind: 'literal', text: readString(scope.text, `${path}.text`) }
  }
  if (kind === 'operands') {
    assertKeys(scope, ['kind', 'prefix', 'separator', 'fallback'], path)
    return {
      kind: 'operands',
      prefix: readString(scope.prefix, `${path}.prefix`),
      separator: readString(scope.separator, `${path}.separator`),
      ...(scope.fallback !== undefined ? { fallback: readString(scope.fallback, `${path}.fallback`) } : {}),
    }
  }
  if (kind === 'firstOperand') {
    assertKeys(scope, ['kind', 'prefix', 'fallback'], path)
    return {
      kind: 'firstOperand',
      prefix: readString(scope.prefix, `${path}.prefix`),
      fallback: readString(scope.fallback, `${path}.fallback`),
    }
  }
  return fail(`${path}.kind`, `unknown scope kind "${kind}"`)
}

/** A fact action may name an operation, never an authorisation verdict. */
const FORBIDDEN_ACTIONS = new Set(['allow', 'deny', 'confirm', 'permit', 'approve', 'reject'])

function readFactSpec(raw: unknown, path: string): DeclarativeFactSpec {
  const fact = readObject(raw, path)
  assertKeys(fact, ['action', 'targetReason', 'provider', 'scope', 'recursive'], path)
  const action = readString(fact.action, `${path}.action`)
  if (FORBIDDEN_ACTIONS.has(action.toLowerCase())) fail(`${path}.action`, `"${action}" is a decision, not an operation`)
  const recursive = fact.recursive
  if (recursive !== undefined && recursive !== true && recursive !== false && recursive !== 'unknown') {
    fail(`${path}.recursive`, 'expected true, false or "unknown"')
  }
  return {
    action,
    targetReason: readString(fact.targetReason, `${path}.targetReason`),
    provider: readString(fact.provider, `${path}.provider`),
    scope: readScopeSpec(fact.scope, `${path}.scope`),
    ...(recursive !== undefined ? { recursive: recursive as boolean | 'unknown' } : {}),
  }
}

function readDialects(raw: unknown, path: string): Dialect[] {
  const values = readStringArray(raw, path)
  for (const value of values) {
    if (!DIALECTS.includes(value as Dialect)) fail(path, `unknown dialect "${value}"`)
  }
  return values as Dialect[]
}

/** Validate one command rule object (JSON or TS-authored) and return a copy. */
export function loadCommandRule(raw: unknown, path = 'rule'): CommandRule {
  const rule = readObject(raw, path)
  assertKeys(rule, ['category', 'id', 'description', 'program', 'dialect', 'match', 'emit'], path)
  if (rule.category !== 'command-recognition') fail(`${path}.category`, 'expected "command-recognition"')
  if (!isStableId(rule.id)) fail(`${path}.id`, `"${String(rule.id)}" is not a stable id`)
  return {
    category: 'command-recognition',
    id: rule.id,
    description: readString(rule.description, `${path}.description`),
    program: readString(rule.program, `${path}.program`),
    dialect: readDialects(rule.dialect, `${path}.dialect`),
    match: readMatchSpec(rule.match, `${path}.match`),
    emit: readFactSpec(rule.emit, `${path}.emit`),
  }
}

/** Validate one policy binding (JSON or TS-authored) and return a copy. */
export function loadPolicyRule(raw: unknown, path = 'policy'): PolicyRule {
  const policy = readObject(raw, path)
  assertKeys(policy, ['category', 'id', 'description', 'appliesTo', 'coreRuleIds'], path)
  if (policy.category !== 'policy') fail(`${path}.category`, 'expected "policy"')
  if (!isStableId(policy.id)) fail(`${path}.id`, `"${String(policy.id)}" is not a stable id`)
  return {
    category: 'policy',
    id: policy.id,
    description: readString(policy.description, `${path}.description`),
    appliesTo: readStringArray(policy.appliesTo, `${path}.appliesTo`).map((id, index) => {
      if (!isStableId(id)) fail(`${path}.appliesTo[${index}]`, `"${id}" is not a stable id`)
      return id
    }),
    coreRuleIds: readStringArray(policy.coreRuleIds, `${path}.coreRuleIds`),
  }
}

/** Load a JSON pack whose rules and policies are declarative data (no handlers).
 * Semantic analyzers are trusted code and must be attached in TS, never JSON. */
export function loadDeclarativePack(raw: unknown, path = 'pack'): Pack {
  const pack = readObject(raw, path)
  assertKeys(pack, ['id', 'name', 'description', 'rules', 'policies'], path)
  if (!isStableId(pack.id)) fail(`${path}.id`, `"${String(pack.id)}" is not a stable id`)
  if (!Array.isArray(pack.rules)) fail(`${path}.rules`, 'expected an array')
  const rules = pack.rules.map((rule, index) => loadCommandRule(rule, `${path}.rules[${index}]`))
  const policies =
    pack.policies === undefined
      ? []
      : ((): PolicyRule[] => {
          if (!Array.isArray(pack.policies)) fail(`${path}.policies`, 'expected an array')
          return (pack.policies as unknown[]).map((policy, index) =>
            loadPolicyRule(policy, `${path}.policies[${index}]`),
          )
        })()
  return {
    id: pack.id,
    name: readString(pack.name, `${path}.name`),
    description: readString(pack.description, `${path}.description`),
    rules,
    ...(policies.length ? { policies } : {}),
  }
}

// ---------------------------------------------------------------------------
// Bounded argv matcher
// ---------------------------------------------------------------------------

function normalizeFlag(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value
}

function matchesPreview(
  args: readonly (string | null)[],
  flags: readonly string[],
  caseInsensitive: boolean,
): string | null {
  for (const value of args) {
    if (typeof value !== 'string') continue
    const key = normalizeFlag(value, caseInsensitive)
    for (const flag of flags) {
      const target = normalizeFlag(flag, caseInsensitive)
      if (key === target || key.startsWith(`${target}=`)) return flag
    }
  }
  return null
}

interface OperandScan {
  readonly values: readonly (string | null)[]
  readonly error?: { readonly status: 'unmodeled'; readonly reason: string }
}

function collectOperands(
  args: readonly (string | null)[],
  start: number,
  table: FlagTable | undefined,
  caseInsensitive: boolean,
): OperandScan {
  const valueFlags = new Set((table?.valueFlags ?? []).map((flag) => normalizeFlag(flag, caseInsensitive)))
  const boolFlags = new Set((table?.boolFlags ?? []).map((flag) => normalizeFlag(flag, caseInsensitive)))
  const values: (string | null)[] = []
  let endOfFlags = false
  for (let index = start; index < args.length; index += 1) {
    const value = args[index]
    if (typeof value !== 'string') {
      values.push(null)
      continue
    }
    if (!endOfFlags && value === '--') {
      endOfFlags = true
      continue
    }
    if (!endOfFlags && value === '-') {
      values.push('-')
      continue
    }
    if (!endOfFlags && value.startsWith('-')) {
      const equals = value.indexOf('=')
      const flag = normalizeFlag(equals < 0 ? value : value.slice(0, equals), caseInsensitive)
      if (boolFlags.has(flag)) continue
      if (valueFlags.has(flag)) {
        if (equals < 0) index += 1
        continue
      }
      return { values, error: { status: 'unmodeled', reason: `unknown-operand-flag:${flag}` } }
    }
    values.push(value)
  }
  return { values }
}

function buildScope(scope: ScopeSpec, literals: readonly string[]): string | null {
  if (scope.kind === 'literal') return scope.text
  if (scope.kind === 'firstOperand') {
    return literals.length ? `${scope.prefix}${literals[0]}` : scope.fallback
  }
  if (literals.length) return `${scope.prefix}${literals.join(scope.separator)}`
  return scope.fallback ?? null
}

function buildFact(rule: CommandRule, scopeText: string, input: MatchInput): NativeFact {
  return {
    action: rule.emit.action,
    target: { kind: 'unknown', reason: rule.emit.targetReason, knownScope: [scopeText] },
    recursive: rule.emit.recursive ?? false,
    preview: false,
    condition: input.condition ?? 'certain',
    ...(input.domain !== undefined ? { domain: input.domain } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    details: { remote: { provider: rule.emit.provider, scope: scopeText } },
  }
}

/** Match one declarative rule against an argv vector. Pure and bounded. */
export function matchDeclarative(rule: CommandRule, input: MatchInput): MatchOutcome {
  if (rule.program.toLowerCase() !== input.program.toLowerCase()) return { status: 'no-match' }
  const dialect = input.dialect ?? 'unknown'
  if (!rule.dialect.includes(dialect)) return { status: 'no-match' }

  const spec = rule.match
  const caseInsensitiveFlags = spec.caseInsensitiveFlags === true
  const caseInsensitiveTokens = spec.caseInsensitiveTokens === true
  const args = input.args

  if (matchesPreview(args, spec.previewFlags ?? [], caseInsensitiveFlags) !== null) {
    return { status: 'preview', ruleId: rule.id }
  }

  let index = 0
  const global = spec.globalFlags
  if (global) {
    const valueFlags = new Set((global.valueFlags ?? []).map((flag) => normalizeFlag(flag, caseInsensitiveFlags)))
    const boolFlags = new Set((global.boolFlags ?? []).map((flag) => normalizeFlag(flag, caseInsensitiveFlags)))
    while (index < args.length) {
      const value = args[index]
      if (typeof value !== 'string') return { status: 'unmodeled', reason: 'dynamic-global-token' }
      if (value === '-' || !value.startsWith('-')) break
      const equals = value.indexOf('=')
      const flag = normalizeFlag(equals < 0 ? value : value.slice(0, equals), caseInsensitiveFlags)
      if (boolFlags.has(flag)) {
        index += 1
        continue
      }
      if (valueFlags.has(flag)) {
        index += equals < 0 ? 2 : 1
        continue
      }
      if (global.skipAssigned === true && equals >= 0) {
        index += 1
        continue
      }
      return { status: 'unmodeled', reason: `unknown-global-flag:${flag}` }
    }
  }

  for (let offset = 0; offset < spec.subcommands.length; offset += 1) {
    if (index + offset >= args.length) return { status: 'no-match' }
    const value = args[index + offset]
    if (typeof value !== 'string') return { status: 'deferred', ruleId: rule.id, reason: 'dynamic-subcommand' }
    const left = caseInsensitiveTokens ? value.toLowerCase() : value
    const right = caseInsensitiveTokens ? spec.subcommands[offset].toLowerCase() : spec.subcommands[offset]
    if (left !== right) return { status: 'no-match' }
  }
  index += spec.subcommands.length

  const required = spec.requireAnyFlags ?? []
  if (required.length > 0) {
    const present = args.some(
      (value) =>
        typeof value === 'string' &&
        required.some(
          (flag) => normalizeFlag(value, caseInsensitiveFlags) === normalizeFlag(flag, caseInsensitiveFlags),
        ),
    )
    if (!present) return { status: 'no-match' }
  }

  if (rule.emit.scope.kind === 'literal') {
    return { status: 'hit', ruleId: rule.id, facts: [buildFact(rule, rule.emit.scope.text, input)], findings: [] }
  }

  const scanned = collectOperands(args, index, spec.operandFlags, caseInsensitiveFlags)
  if (scanned.error) return scanned.error
  if (spec.literalOnly !== false && scanned.values.some((value) => value === null)) {
    return { status: 'deferred', ruleId: rule.id, reason: 'dynamic-operand' }
  }
  const literals = scanned.values.filter((value): value is string => typeof value === 'string')
  const scopeText = buildScope(rule.emit.scope, literals)
  if (scopeText === null) return { status: 'recognized-no-risk', ruleId: rule.id }
  return { status: 'hit', ruleId: rule.id, facts: [buildFact(rule, scopeText, input)], findings: [] }
}
