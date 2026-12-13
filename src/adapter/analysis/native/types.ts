// 原生规则包约定：一个 guardrails *规则包* 用来描述如何识别某个工具
// 以及它产出何种结构化事实的稳定接口。规则包只返回事实；src/core/decision.ts 中
// 的单一决策点仍然拥有每一个放行/确认/拒绝结果。
//
// 三项职责被放在三个不同的类型上，绝不混用：
//   - 命令识别规则（`CommandRule`）：声明式、可 JSON 序列化，对 argv 向量做匹配
//     —— 程序 + 字面子命令路径 + 受限的参数角色/条件。它们只识别命令并产出一个
//     结构化操作事实模板。
//   - 语义分析器（`SemanticAnalyzer` / `Handler`）：受信任的 TypeScript 代码，用于
//     声明式规则无法表达的解析（动态操作数、范围计算）。它们只返回结构化事实/
//     发现。
//   - 策略规则（`PolicyRule`）：声明具名核心决策规则消费本规则包的事实。注册表
//     校验这些引用，但绝不求值策略——src/core/decision.ts 中的单一决策点拥有
//     每一个放行/确认/拒绝结果。
//
// 本约定内没有任何东西能授权一个动作或调用执行工具：识别与处理器都是返回数据的
// 纯函数，事实形状没有 decision/effect/allow 字段。规则在构造上就无法放宽或禁用
// 门禁。

// 归一化的操作目标、执行域、方言与操作事实由 `src/core/facts.ts` 单一契约拥有；
// 这里复用它们（并转出给既有导入方），而不是并行维护第二套定义。
import type { Dialect, ExecutionDomain, OperationFact, RiskFinding } from '../../../core/facts.js'

export type { Dialect, ExecutionDomain, OperationTarget } from '../../../core/facts.js'

/** 规则职责判别符。 */
export type RuleCategory = 'command-recognition' | 'semantic-analyzer' | 'policy'

/** 稳定标识符格式 `<pack>.<rule>`：小写、点分隔的各段。 */
const STABLE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/

/** 当 `value` 是格式良好的稳定规则 id（`<pack>.<rule>`）时返回 true。 */
export function isStableId(value: unknown): value is string {
  return typeof value === 'string' && STABLE_ID.test(value)
}

/** 加载器/注册表对任何未通过结构校验的规则抛出。
 * 非法规则会显式失败（绝不静默跳过），因此坏的规则包无法加载。 */
export class RuleValidationError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'RuleValidationError'
    this.code = code
  }
}

/**
 * 规则或处理器提交的一条结构化操作事实——即公共契约的 `OperationFact`
 *（action/target/recursive/preview/condition 加上可选 context/details），并有意不含
 * 任何决策字段。
 */
export type NativeFact = OperationFact

/** 一条结构化风险发现（`env.candidate` 形状），绝不是决策——公共契约的 `RiskFinding`。 */
export type NativeFinding = RiskFinding

/** 声明式匹配器遍历 argv 时可跳过的标志族。 */
export interface FlagTable {
  readonly valueFlags?: readonly string[]
  readonly boolFlags?: readonly string[]
}

/** 有界条件词汇：跳过/跟随标志并检测预览探测。
 * `skipAssigned` 跳过任何形如 `-x=y` 的前导 token（terraform 风格）。 */
export interface GlobalFlagTable extends FlagTable {
  readonly skipAssigned?: boolean
}

/**
 * 声明式匹配规格——命令规则的 JSON 可序列化核心。它不含程序/方言（那些在规则上），
 * 也不含任意代码、正则、网络或无界匹配。每个字段都是有限的、经校验的字面量。
 */
export interface DeclarativeMatchSpec {
  /** 程序之后的有序字面子命令 token（例如 ['state', 'rm']）。 */
  readonly subcommands: readonly string[]
  /** 不区分大小写比较标志（会折叠大小写的 POSIX 工具；默认 false）。 */
  readonly caseInsensitiveFlags?: boolean
  /** 不区分大小写比较子命令 token（默认 false）。 */
  readonly caseInsensitiveTokens?: boolean
  /** 可出现在子命令路径之前的已知选项。 */
  readonly globalFlags?: GlobalFlagTable
  /** 收集路径之后操作数时可识别的已知选项。 */
  readonly operandFlags?: FlagTable
  /** 这些 token 中任意一个（或其 `--flag=` 形式）都会使该行成为纯预览。 */
  readonly previewFlags?: readonly string[]
  /** 至少需要出现这些标志之一，否则规则不适用。 */
  readonly requireAnyFlags?: readonly string[]
  /** 为 true（默认）时，动态操作数交给代码处理器。 */
  readonly literalOnly?: boolean
}

/** 匹配规则如何将字面操作数转换为远程范围字符串。 */
export type ScopeSpec =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'operands'; readonly prefix: string; readonly separator: string; readonly fallback?: string }
  | { readonly kind: 'firstOperand'; readonly prefix: string; readonly fallback: string }

/** 声明式规则的事实模板；范围由操作数填充。 */
export interface DeclarativeFactSpec {
  readonly action: string
  readonly targetReason: string
  readonly provider: string
  readonly scope: ScopeSpec
  readonly recursive?: boolean | 'unknown'
}

/** 一条命令识别规则：声明式 argv 匹配加事实模板。 */
export interface CommandRule {
  readonly category: 'command-recognition'
  readonly id: string
  readonly description: string
  readonly program: string
  readonly dialect: readonly Dialect[]
  readonly match: DeclarativeMatchSpec
  readonly emit: DeclarativeFactSpec
}

/** 交给处理器的请求信封；保留 argv、方言、domain、来源和 condition，
 * 使处理器无需重新推导它们。 */
export interface HandlerInput {
  readonly program: string
  readonly args: readonly (string | null)[]
  readonly dialect: Dialect
  readonly domain: ExecutionDomain
  readonly context: Readonly<Record<string, unknown>>
  readonly origin: Readonly<Record<string, unknown>>
  readonly condition: NativeFact['condition']
}

/** 处理器的结构化输出：仅事实以及（可选的）风险发现。 */
export interface HandlerResult {
  readonly facts: readonly NativeFact[]
  readonly findings: readonly NativeFinding[]
}

/** 一个受信任的语义分析器：从 argv 到结构化证据的纯函数。 */
export type Handler = (input: HandlerInput) => HandlerResult

/** 为声明式规则无法表达的解析而注册的代码处理器。 */
export interface SemanticAnalyzer {
  readonly category: 'semantic-analyzer'
  readonly id: string
  readonly description: string
  readonly program: string
  readonly analyze: Handler
}

/** 一个策略绑定：声明哪些核心规则消费本规则包的事实。
 * 绝不在此处求值——src/core/decision.ts 是单一决策点。 */
export interface PolicyRule {
  readonly category: 'policy'
  readonly id: string
  readonly description: string
  /** 本规则包中被消费事实的命令规则/分析器的 ID。 */
  readonly appliesTo: readonly string[]
  /** 核心决策规则 ID；仅声明以供追溯，不求值。 */
  readonly coreRuleIds: readonly string[]
}

/** 一个规则包：三种规则种类的具名、唯一标识的捆绑。 */
export interface Pack {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly rules: readonly CommandRule[]
  readonly analyzers?: readonly SemanticAnalyzer[]
  readonly policies?: readonly PolicyRule[]
}

/** NativeRegistry.match/collect 的输入。 */
export interface MatchInput {
  readonly program: string
  readonly args: readonly (string | null)[]
  readonly dialect?: Dialect
  readonly domain?: ExecutionDomain
  readonly context?: Readonly<Record<string, unknown>>
  readonly origin?: Readonly<Record<string, unknown>>
  readonly condition?: NativeFact['condition']
}

/**
 * 匹配结果。下列 status 显式命名了可接受的语义：
 *   - hit               已识别并产出了结构化证据
 *   - preview           识别为纯预览/帮助探测（无事实）
 *   - recognized-no-risk 已识别但没有破坏性范围（用法错误）
 *   - deferred          需要代码处理器（动态操作数 / 复杂范围）
 *   - unmodeled         工具已知但此形态未建模
 *   - no-match          本规则包对该程序没有可处理项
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

/**
 * 生产前门把注册表结果交给命令目录的判别结果——`MatchOutcome` 的归类投影，供调用方
 * 明确区分各类结局而不必再次解构。每个 `kind` 对应命令目录的一个真实分支：
 *   - `hit`      已识别并产出结构化事实/发现；调用方直接发出，不回退。
 *   - `no-risk`  已识别为预览/无破坏性范围（preview / recognized-no-risk）；不产事实、
 *                不回退。
 *   - `unmodeled` 工具已知但此形态未建模，或需代码处理器（unmodeled / deferred）；
 *                代码处理器可能已咨询既有 handler，调用方保留覆盖缺口、不再回退重跑。
 *   - `fault`    原生匹配/处理器抛错；调用方按分析故障（fault）处理。
 *   - `unhandled` 本注册表对该程序不处理（未覆盖 / 包未启用 / 选项结束符 `--`）；
 *                调用方回退既有处理器，等价于“未命中”。
 * 事实与发现只在 `hit` 携带，来源/执行域/条件保留在每个事实自身。
 */
export type NativeDispatchOutcome =
  | {
      readonly kind: 'hit'
      readonly ruleId: string
      readonly facts: readonly NativeFact[]
      readonly findings: readonly NativeFinding[]
    }
  | { readonly kind: 'no-risk'; readonly status: 'preview' | 'recognized-no-risk'; readonly ruleId: string }
  | { readonly kind: 'unmodeled'; readonly status: 'unmodeled' | 'deferred'; readonly reason: string }
  | { readonly kind: 'fault'; readonly reason: string; readonly error?: unknown }
  | { readonly kind: 'unhandled' }
