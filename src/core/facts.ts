// facts — 分析事实与观测的**唯一公共契约**。
//
// 本模块是“操作事实 / 目标 / 执行上下文 / 条件 / 来源 / 覆盖状态 / 风险发现”的唯一
// 权威定义。其余模块（`core/decision.ts`、`adapter/analysis/native/types.ts`、
// `adapter/evidence/types.ts`、`adapter/analysis/command-types.ts`、
// `adapter/analysis/index.ts`）一律 **import 或别名** 这些类型，不各自定义、不保留
// 平行模型。
//
// 分层约束：本文件位于 `src/core`，**绝不** import `src/adapter/**` 或
// `@deepseek-ai/*`；方向恒为 adapter → core。`decision.ts` 只依赖 core 模块。
//
// 两段式事实：
//   - `EmittedOperationFact`：分析层“发出”的原始事实。`target` 是解析器/提供者产出
//     的动态值（可能是尚未规范化的 `{ kind: 'pattern', base, glob }` 等形态），因此
//     此处的 `target` 类型为 `unknown`。这是分析的动态输入边界。
//   - `OperationFact`：把 `target` 收窄为规范化判别联合 `OperationTarget` 之后的
//     结构化事实；由原生规则包（`NativeFact`）、证据层（`EvidenceOperation`）与决策层
//     共同消费。二者是同一契约的两级细化，不是竞争模型。
//
// 事实只承载“发生了什么”（action/target/condition/preview…），**不含任何**
// decision/effect/allow 字段：授权判定仍只属于 `core/decision.ts` 的单一决策点。

/** 归一化参数向量：已解析的词是字符串，动态解析的词（变量、替换、展开）是 null。 */
export type Argv = (string | null)[]

/** 各分析/证据层共享的执行上下文（结构；全部字段可选）。
 *
 * 只放纯公共基座字段（domain/cwd/platform 等）；各适配层可通过索引签名附加自己的
 * 字段，无需回改本定义。定义在 core；`adapter/context.ts` 仅做 `export type` 转出，
 * 公共导入路径与类型名保持不变。 */
export interface ExecutionContext {
  [key: string]: unknown
  domain?: string
  cwd?: string
  platform?: string
  distribution?: string
  user?: string
}

/** 粗略的执行 domain；`unknown` 表示无法证明。 */
export type ExecutionDomain = 'host' | 'wsl' | 'ssh' | 'container' | 'remote' | 'unknown'

/** argv 向量产出时所处的执行方言。 */
export type Dialect = 'posix' | 'powershell' | 'cmd' | 'unknown'

/** 事实的条件确定性（分析层 `combineCondition` 的取值域）。 */
export type ExecutionCondition = 'certain' | 'possible' | 'unknown'

/** 一次分析的覆盖状态：complete=完整、partial=有缺口、fault=分析失败。 */
export type CoverageStatus = 'complete' | 'partial' | 'fault'

/** 一条覆盖缺口（分析层上报“某单元未被覆盖”的声明，不是失败）。 */
export interface CoverageGap {
  kind: string
  unitId?: string
  origin?: unknown
}

/** 一条结构化检查问题（取证或分析在具体阶段发现的故障/降级）。
 *
 * `reason` 保持 `unknown`：它可能是错误码、错误消息或摘要，取自各探测边界，消费方
 * 自行收窄（决策层的 `readIssues` 会把它归一为字符串）。 */
export interface CoverageIssue {
  kind: string
  reason?: unknown
  path?: string
}

/**
 * 归一化的操作目标判别联合。
 *
 * `exact` 精确路径集合；`subtree` 子树根（可选 `maxDepth` 供证据层递归观察）；
 * `pattern` 通配基准 + 模式（`glob` 为部分提供者给出的原始通配串别名）；
 * `unknown` 无法枚举的目标，携带已证明的 `knownScope`。
 */
export type OperationTarget =
  | { kind: 'exact'; paths: string[] }
  | { kind: 'subtree'; root: string; maxDepth?: number | null }
  | { kind: 'pattern'; base: string; pattern: string; glob?: string }
  | { kind: 'unknown'; reason: string; knownScope: string[] }

/**
 * 分析层发出、尚未规范化的操作目标读取视图（动态边界的结构投影）。
 *
 * 解析器与提供者产出的目标可能是 `{ kind: 'pattern', base, glob }`、只带 `base` 的
 * pattern、带 `maxDepth` 的 subtree 等尚未满足 `OperationTarget` 严格联合的形态。
 * 证据层在规范化之前读取这些字段；唯一规范化点是决策层的 `readTarget`。本类型即
 * `EmittedOperationFact.target` 的非空视图，字段保持宽松（`reason` 可为错误对象摘要）。
 */
export interface EmittedTarget {
  [key: string]: unknown
  kind: string
  paths?: unknown[]
  root?: unknown
  base?: unknown
  maxDepth?: unknown
  pattern?: unknown
  glob?: unknown
  reason?: unknown
  knownScope?: unknown[]
}

/** 分析层发出的原始操作事实：`target` 尚未规范化（动态边界）。 */
export interface EmittedOperationFact {
  readonly action: string
  readonly target: unknown
  readonly recursive: boolean | 'unknown'
  readonly preview: boolean
  readonly condition: ExecutionCondition
  readonly context?: ExecutionContext
  readonly origin?: Record<string, unknown>
  readonly domain?: ExecutionDomain
  readonly details?: unknown
}

/** 结构化操作事实：`target` 已收窄为 `OperationTarget`，供原生包/证据/决策消费。 */
export interface OperationFact extends Omit<EmittedOperationFact, 'target'> {
  readonly target: OperationTarget
}

/** 一条结构化风险发现（`env.candidate` 形状），绝不是决策。 */
export interface RiskFinding {
  kind: string
  reason: string
  knownScope?: string[]
}

/** 分析层发出的原始风险发现：`kind`/`reason`/`knownScope` 尚未规范化的动态值
 * （`env.candidate` 直接接收解析器产出的任意值），另带来源。是 `RiskFinding` 的
 * 动态发出边界形态，由分析入口消费；规范化为 `RiskFinding` 在证据/决策侧完成。 */
export interface EmittedRiskFinding {
  kind: unknown
  reason: unknown
  knownScope: unknown
  origin: Record<string, unknown>
}

/** 一条灾难性身份命中（规则 id + 观察到的路径 + 动作）。 */
export interface OperationIdentity {
  ruleId: string
  path: string
  action: string
}

/** 一条受保护路径命中（路径 + 动作）。 */
export interface ProtectedHit {
  path: string
  action: string
}

/** 一条 Git 风险观察（受影响路径 + 原因）。 */
export interface GitRisk {
  paths: string[]
  reason: string
}

/** 一个分析来源的种类。 */
export type SourceKind = 'argv' | 'inline' | 'file' | 'package-script'

/**
 * 一次分析的统一结果形状（覆盖状态 + 操作事实 + 风险发现 + 缺口）。
 *
 * 操作与发现都参数化，允许同一契约在两级事实间复用而不必各建一套：
 *   - 分析层发出：`AnalysisResult<EmittedOperationFact, EmittedRiskFinding>`（`target`、
 *     `kind`/`reason` 等仍是解析器产出的动态值）。
 *   - 证据/决策侧：`AnalysisResult<OperationFact, RiskFinding>`（操作目标已归一化、
 *     风险发现已收窄）。
 * 数组保持可变：分析层在构建期 push 事实；证据层只读消费，用 `ReadonlyAnalysisResult`
 * 取得只读投影，不据此改写上游事实。
 */
export interface AnalysisResult<TOperation = OperationFact, TCandidate = RiskFinding> {
  status: CoverageStatus
  operations: TOperation[]
  candidates: TCandidate[]
  gaps: CoverageGap[]
  inlineCredential?: boolean
  credentialTextMention?: boolean
}

/**
 * `AnalysisResult` 的只读投影：字段与数组元素全部只读，供证据层等下游观察方消费。
 *
 * 只读的是“视图”本身——它不冻结上游对象，也不允许下游通过该视图改写分析事实。
 * 需要可变数组的构建方（分析入口）用可变的 `AnalysisResult`。
 */
export interface ReadonlyAnalysisResult<TOperation = OperationFact, TCandidate = RiskFinding> {
  readonly status: CoverageStatus
  readonly operations: readonly TOperation[]
  readonly candidates: readonly TCandidate[]
  readonly gaps: readonly CoverageGap[]
  readonly inlineCredential?: boolean
  readonly credentialTextMention?: boolean
}
