// 静态原生规则注册表：注册、查找、唯一性与结构校验，外加一个纯匹配器，它遍历
// 声明式规则，并对规则无法表达的解析回退到受信任的代码处理器。
//
// 注册表从不授权，也从不产出到执行环境。它返回结构化事实/发现，并从
// commands.ts（经 `dispatch.ts`）作为 Terraform/Pulumi 前门被查询；
// 返回的事实被回放进分析器 env，绝不用于决策。

import {
  RuleValidationError,
  isStableId,
  type CommandRule,
  type Dialect,
  type ExecutionDomain,
  type HandlerInput,
  type MatchInput,
  type MatchOutcome,
  type NativeFact,
  type NativeFinding,
  type Pack,
  type PolicyRule,
  type SemanticAnalyzer,
} from './types.js'
import { loadCommandRule, loadPolicyRule, matchDeclarative } from './declarative.js'

type RuleEntry = CommandRule | SemanticAnalyzer | PolicyRule

const PACK_KEYS = ['id', 'name', 'description', 'rules', 'analyzers', 'policies'] as const

function invalid(path: string, message: string): never {
  throw new RuleValidationError('invalid-pack', `${path}: ${message}`)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateAnalyzer(raw: unknown, path: string): SemanticAnalyzer {
  if (!isPlainObject(raw)) invalid(path, 'expected an object')
  const analyzer = raw
  if (analyzer.category !== 'semantic-analyzer') invalid(`${path}.category`, 'expected "semantic-analyzer"')
  if (!isStableId(analyzer.id)) invalid(`${path}.id`, `"${String(analyzer.id)}" is not a stable id`)
  if (typeof analyzer.program !== 'string' || analyzer.program.length === 0)
    invalid(`${path}.program`, 'expected a non-empty string')
  if (typeof analyzer.description !== 'string' || analyzer.description.length === 0) {
    invalid(`${path}.description`, 'expected a non-empty string')
  }
  if (typeof analyzer.analyze !== 'function') invalid(`${path}.analyze`, 'expected a function')
  const allowed = ['category', 'id', 'description', 'program', 'analyze']
  for (const key of Object.keys(analyzer)) {
    if (!allowed.includes(key)) invalid(`${path}.${key}`, 'unknown field')
  }
  return analyzer as unknown as SemanticAnalyzer
}

interface ValidatedPack {
  readonly pack: Pack
  readonly entries: readonly RuleEntry[]
}

/** 结构校验一个规则包，返回归一化副本及其条目。 */
function validatePack(input: unknown, path: string): ValidatedPack {
  if (!isPlainObject(input)) invalid(path, 'expected an object')
  const pack = input
  for (const key of Object.keys(pack)) {
    if (!(PACK_KEYS as readonly string[]).includes(key)) invalid(`${path}.${key}`, 'unknown field')
  }
  if (!isStableId(pack.id)) invalid(`${path}.id`, `"${String(pack.id)}" is not a stable id`)
  if (typeof pack.name !== 'string' || pack.name.length === 0) invalid(`${path}.name`, 'expected a non-empty string')
  if (typeof pack.description !== 'string' || pack.description.length === 0) {
    invalid(`${path}.description`, 'expected a non-empty string')
  }
  if (!Array.isArray(pack.rules)) invalid(`${path}.rules`, 'expected an array')
  const rules = pack.rules.map((rule, index) => loadCommandRule(rule, `${path}.rules[${index}]`))
  const analyzers =
    pack.analyzers === undefined
      ? []
      : ((): SemanticAnalyzer[] => {
          if (!Array.isArray(pack.analyzers)) invalid(`${path}.analyzers`, 'expected an array')
          return (pack.analyzers as unknown[]).map((analyzer, index) =>
            validateAnalyzer(analyzer, `${path}.analyzers[${index}]`),
          )
        })()
  const policies =
    pack.policies === undefined
      ? []
      : ((): PolicyRule[] => {
          if (!Array.isArray(pack.policies)) invalid(`${path}.policies`, 'expected an array')
          return (pack.policies as unknown[]).map((policy, index) =>
            loadPolicyRule(policy, `${path}.policies[${index}]`),
          )
        })()

  const entries: RuleEntry[] = [...rules, ...analyzers, ...policies]

  // 引用合法性：策略只能消费本规则包内的规则/分析器。
  const declared = new Set<string>([...rules.map((rule) => rule.id), ...analyzers.map((analyzer) => analyzer.id)])
  for (const policy of policies) {
    for (const reference of policy.appliesTo) {
      if (!declared.has(reference)) {
        invalid(`${path}.policies`, `policy "${policy.id}" references unknown rule "${reference}"`)
      }
    }
  }

  return {
    pack: {
      id: pack.id,
      name: pack.name,
      description: pack.description,
      rules,
      ...(analyzers.length ? { analyzers } : {}),
      ...(policies.length ? { policies } : {}),
    },
    entries,
  }
}

export interface RegistryOptions {
  readonly packs?: readonly Pack[]
}

/** 原生规则包的静态注册表。id 在每个注册表实例内唯一。 */
export class NativeRegistry {
  private readonly packs: Pack[] = []
  private readonly entries = new Map<string, RuleEntry>()
  private readonly rulesByProgram = new Map<string, CommandRule[]>()
  private readonly analyzersByProgram = new Map<string, SemanticAnalyzer>()

  constructor(options: RegistryOptions = {}) {
    for (const pack of options.packs ?? []) this.register(pack)
  }

  /** 注册一个规则包。任何无效项都会抛出 `RuleValidationError`。 */
  register(pack: Pack): this {
    const { pack: normalised, entries } = validatePack(pack, `pack(${String((pack as { id?: unknown }).id)})`)

    const localIds = new Set<string>()
    for (const entry of entries) {
      if (this.entries.has(entry.id) || localIds.has(entry.id)) {
        throw new RuleValidationError('duplicate-id', `duplicate rule id "${entry.id}"`)
      }
      localIds.add(entry.id)
    }

    this.packs.push(normalised)
    for (const entry of entries) this.entries.set(entry.id, entry)
    for (const rule of normalised.rules) {
      const key = rule.program.toLowerCase()
      const list = this.rulesByProgram.get(key)
      if (list) list.push(rule)
      else this.rulesByProgram.set(key, [rule])
    }
    for (const analyzer of normalised.analyzers ?? []) {
      const key = analyzer.program.toLowerCase()
      if (this.analyzersByProgram.has(key)) {
        throw new RuleValidationError('duplicate-program', `duplicate analyzer program "${analyzer.program}"`)
      }
      this.analyzersByProgram.set(key, analyzer)
    }
    return this
  }

  /** 按稳定 id 查找任意规则/分析器/策略。 */
  get(id: string): RuleEntry | undefined {
    return this.entries.get(id)
  }

  /** 所有已注册的规则包（归一化副本）。 */
  list(): readonly Pack[] {
    return this.packs
  }

  /** 当前注册的每个条目 id（用于唯一性检查）。 */
  ids(): readonly string[] {
    return [...this.entries.keys()]
  }

  /** 是否有任一已注册的命令规则或语义分析器覆盖 `program`。主分派据此决定是否
   * 查询本注册表，因此新增规则包无需在主分派里追加程序名分支。 */
  handlesProgram(program: string): boolean {
    const key = program.toLowerCase()
    return this.rulesByProgram.has(key) || this.analyzersByProgram.has(key)
  }

  /** 匹配一个 argv 向量：先声明式规则，再代码处理器。 */
  match(input: MatchInput): MatchOutcome {
    const program = input.program.toLowerCase()
    const rules = this.rulesByProgram.get(program) ?? []
    let pending: MatchOutcome | undefined
    for (const rule of rules) {
      const outcome = matchDeclarative(rule, input)
      if (outcome.status === 'no-match') continue
      if (outcome.status === 'deferred' || outcome.status === 'unmodeled') {
        pending = outcome
        continue
      }
      return outcome
    }
    const analyzer = this.analyzersByProgram.get(program)
    if (analyzer) {
      const result = analyzer.analyze(toHandlerInput(input))
      if (result.facts.length > 0 || result.findings.length > 0) {
        return {
          status: 'hit',
          ruleId: analyzer.id,
          facts: result.facts.map((fact) => stampFact(fact, input)),
          findings: result.findings,
        }
      }
    }
    if (pending) return pending
    if (rules.length > 0 || analyzer) return { status: 'unmodeled', reason: `no rule matched for "${program}"` }
    return { status: 'no-match' }
  }

  /** 便捷方法：匹配产出的结构化事实/发现（没有则为空）。 */
  collect(input: MatchInput): { facts: readonly NativeFact[]; findings: readonly NativeFinding[] } {
    const outcome = this.match(input)
    if (outcome.status === 'hit') return { facts: outcome.facts, findings: outcome.findings }
    return { facts: [], findings: [] }
  }
}

function toHandlerInput(input: MatchInput): HandlerInput {
  return {
    program: input.program,
    args: input.args,
    dialect: (input.dialect ?? 'unknown') as Dialect,
    domain: (input.domain ?? 'unknown') as ExecutionDomain,
    context: input.context ?? {},
    origin: input.origin ?? {},
    condition: input.condition ?? 'certain',
  }
}

/** 填充代码处理器省略的信封字段，使事实自描述。 */
function stampFact(fact: NativeFact, input: MatchInput): NativeFact {
  return {
    ...fact,
    condition: fact.condition ?? input.condition ?? 'certain',
    ...(fact.domain === undefined && input.domain !== undefined ? { domain: input.domain } : {}),
    ...(fact.origin === undefined && input.origin !== undefined ? { origin: input.origin } : {}),
  }
}

/** 供测试使用的工厂；生产前门用 `dispatch.ts` 中的 `createNativeRegistry()` 构建
 * 其注册表。 */
export function createRegistry(packs: readonly Pack[] = []): NativeRegistry {
  return new NativeRegistry({ packs })
}
