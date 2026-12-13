// 分析、取证和判定共享操作事实。合法内部事实在分析入口一次性构造：目标在此经
// `constructOperationTarget` 归一为 `OperationTarget`，取证与判定直接消费同一对象，
// 不再各自解释宽松形态。事实本身不授予执行权限。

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
  recognition?: string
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
 * `pattern` 通配基准 + 模式（`glob` 为部分提供者给出的原始通配串别名，`dialect` 为产出
 * 方言标注）；`unknown` 无法枚举的目标，携带原因与（若已证明的）`knownScope`。
 */
export type OperationTarget =
  | { kind: 'exact'; paths: string[] }
  | { kind: 'subtree'; root: string; maxDepth?: number | null }
  | { kind: 'pattern'; base: string; pattern: string; glob?: string; dialect?: string }
  | { kind: 'unknown'; reason: string; knownScope?: string[] }

/** 把字符串列表按原样复制为 string[]（跳过非字符串），不做数量截断——取证输入必须完整。 */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) if (typeof entry === 'string') out.push(entry)
  return out
}

/**
 * 构造归一化的 `OperationTarget`——分析入口产出事实与判定消费外部动态输入共用的唯一构造
 * 函数。对已归一的目标幂等，故可安全地在每条消费边界再次调用。
 *
 * 逐分支显式读取并校验确实被消费的字段（exact.paths、subtree.root/maxDepth、
 * pattern.base/pattern/glob/dialect、unknown.reason/knownScope），不信任任意附加属性。
 * exact 路径只要含一个非字符串/空串即整体降级为 unknown（绝不“过滤坏元素后把剩余当完整
 * 确证”）。`base`/`pattern` 皆空时判为 unknown（与既有判定一致，不因 glob 放宽）。
 */
export function constructOperationTarget(raw: unknown): OperationTarget {
  if (typeof raw !== 'object' || raw === null) return { kind: 'unknown', reason: 'malformed target expression' }
  const r = raw as Record<string, unknown>
  if (r.kind === 'exact') {
    if (!Array.isArray(r.paths) || r.paths.length === 0)
      return { kind: 'unknown', reason: 'exact target carried no paths' }
    const paths: string[] = []
    for (const entry of r.paths) {
      if (typeof entry !== 'string' || entry === '')
        return { kind: 'unknown', reason: 'exact target carried a non-text path' }
      paths.push(entry)
    }
    return { kind: 'exact', paths }
  }
  if (r.kind === 'subtree') {
    if (typeof r.root !== 'string' || r.root === '') return { kind: 'unknown', reason: 'subtree root unresolved' }
    const target: { kind: 'subtree'; root: string; maxDepth?: number | null } = { kind: 'subtree', root: r.root }
    if (typeof r.maxDepth === 'number' && Number.isInteger(r.maxDepth) && r.maxDepth >= 0) target.maxDepth = r.maxDepth
    else if (r.maxDepth === null) target.maxDepth = null
    return target
  }
  if (r.kind === 'pattern') {
    const base = typeof r.base === 'string' ? r.base : ''
    const pattern = typeof r.pattern === 'string' ? r.pattern : ''
    if (!base && !pattern) return { kind: 'unknown', reason: 'pattern target carried no base or pattern' }
    const target: { kind: 'pattern'; base: string; pattern: string; glob?: string; dialect?: string } = {
      kind: 'pattern',
      base,
      pattern,
    }
    if (typeof r.glob === 'string') target.glob = r.glob
    if (typeof r.dialect === 'string') target.dialect = r.dialect
    return target
  }
  const reason = typeof r.reason === 'string' ? r.reason : 'unresolved target'
  // knownScope 仅在提供者确实给出字符串数组时保留（不凭空添加必填属性）。
  return Array.isArray(r.knownScope)
    ? { kind: 'unknown', reason, knownScope: stringList(r.knownScope) }
    : { kind: 'unknown', reason }
}

/** 操作事实：目标已在分析入口归一为 `OperationTarget`，供取证/判定直接消费。 */
export interface OperationFact {
  readonly action: string
  readonly target: OperationTarget
  readonly recursive: boolean | 'unknown'
  readonly preview: boolean
  readonly condition: ExecutionCondition
  readonly context?: ExecutionContext
  readonly origin?: Record<string, unknown>
  readonly domain?: ExecutionDomain
  readonly details?: unknown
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
 * 操作侧恒为已归一的 `OperationFact`（目标在分析入口构造）；风险发现侧在发出时仍是
 * 解析器动态值（`EmittedRiskFinding`），由证据/决策侧收窄为 `RiskFinding`。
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
