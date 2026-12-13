// dsh-gate — 执行本地门禁：异步预执行分析流水线、有界的插件自有审批，以及最终的单调 WeakMap 守卫。
//
// 接线契约（官方，已对照 DSH 0.2.2-rc.2 验证）：
//   - `tools/pre-execute` 瀑布流为一个 ToolExecution 计算完整证据链与决策并把结果绑定到它；
//     `ctx.tools.guard`（同步、单调）只消费已完成的结果，绝不运行分析。
//   - PreToolDecision: allow | deny{reason} | cancel | ask{reason?, displayReason?}。
//     我们在插件侧解析自己的 ask（DSR-016/023）：只有按时的 `allowed-once` 结果才授予；
//     被拒绝/被取消/不可用/超时以及任何未知结果都拒绝（封闭联合，绝不把未知读作授予）。
//   - 分析 signal 通过 AbortSignal.any 把插件生命周期与调用方的取消关联起来；审批等待会
//     增加一个自有定时器控制器。
//   - 每个 context effect 都注册一个 disposer（ctx.effect(() => () => teardown)），
//     使插件卸载时移除钩子、中止进行中的分析，并且只释放一次分析器。
//
// 失败立场：
//   - 一次必需执行（命令面 / 结构化目标 / HTTP 面）若没有已完成的分析，就是最终守卫处的
//     有界故障 → 拒绝。
//   - 设计性跳过（DSR-022 全部不管的情形）不经分析直接放行。
//   - 每个门禁故障都渲染一条稳定、净化后的诊断；原始命令文本与参数绝不进入 reason。
//
// 审批后复查（需求 R-09）：授予只释放当前这一次调用。从目标的视角看等待是无界的——命令文本
// 可能读取内容会变的脚本文件，而补丁 manifest 的目标位于用户决策期间可能变化的文件系统上。
// 因此在 `allowed-once` 之后，门禁会针对实时状态重新运行完整流水线：重新规划（重读任何
// manifest）、重新分析（重读脚本源码）、重新读取最新有效配置（策略 + 领域包）、重新取证，并给出新的裁决。
// 操作/目标语义、证据版本（inventory.fingerprint，否则用决策 scope），以及决策本身必须仍然一致；
// 一次拒绝、scope 变化或分析降级都会拒绝分发，而新的确认只在按复查时最新有效配置计算的剩余等待预算内重新询问。
//
// 调用级授权生命周期：普通审批与最小自保护（`plugin_manager` 削弱自身）共用 `runAuthorization`
// 一条显式状态迁移（asking → recheck → … → released/refused），不保留独立审批分支；一次性授权
// 只绑定当前宿主调用并在最终守卫处原子消费，取消/超时/卸载/异常一律收敛为拒绝。

import { DEFAULT_ASK_TIMEOUT_MS, ASK_TIMEOUT_MAX } from '../core/rules.js'
import { CHECK_FAILED_RULE } from '../core/decision.js'
import { confirmSummary } from './confirm-text.js'
import { classifyPluginManagerCall, selfProtectIdentity, type SelfProtectHit } from './selfprotect.js'
import { randomUUID } from 'node:crypto'
import { planExecution, requiresAnalysis, workspaceRootOf, type DshCtx, type Execution } from './dsh-input.js'

/** 一个注入的策略裁决（结构化；字段随 kind 而变）。 */
interface Verdict {
  kind: 'allow' | 'confirm' | 'deny'
  ruleId?: string
  ruleIds?: string[]
  reason?: string
  trigger?: string
  scope?: unknown
  gaps?: unknown[]
  fault?: boolean
  [key: string]: unknown
}

/** 门禁读取的实时归一化策略快照子集。 */
interface PolicyLike {
  askTimeoutMs?: unknown
  alwaysAsk?: unknown
}

/** 一次有界询问得到的插件自有授予结果（显式判别联合）。 */
type Grant = { granted: true; channel: string; policy: string } | { granted: false; reason: string }

/** 询问通道的原始结果（尚未附加渠道/策略名，由 askVia* 归一为 Grant）。 */
type AskOutcome = { granted: true } | { granted: false; reason: string }

/** 批准后重新验证可见的上一轮状态：分析、证据与裁决三者必须保持一致。 */
type RecheckSnapshot = { analysis: unknown; evidence: unknown; verdict: Verdict }

/**
 * 批准后重新验证的显式结果（判别联合）。普通审批运行完整重新规划/分析/判定并回传
 * 复查时生效的最新策略；最小自保护不分析，直接回传 `allow`。
 */
type RecheckOutcome =
  | { kind: 'aborted' }
  | { kind: 'budget' }
  | { kind: 'changed' }
  | { kind: 'faulted'; decision: Verdict }
  | { kind: 'verdict'; analysis: unknown; evidence: unknown; verdict: Verdict; policy: PolicyLike }

/** 分析取证 + 策略判定之后的首次落点（判别联合）。 */
type InitialDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; decision: Verdict }
  | {
      kind: 'confirm'
      verdict: Verdict
      reason: string
      confirm: ConfirmInfo
      policy: PolicyLike
      analysis: unknown
      evidence: unknown
    }

/** 授权生命周期返回的终局（判别联合）。`record` 是本次调用的一次性确认，绝不跨调用。 */
type AuthOutcome =
  { kind: 'allow'; record: ConfirmedGrant | null } | { kind: 'deny'; reason: string; decision: Verdict }

/**
 * 授权生命周期内部状态（判别联合）。驱动循环在 `asking`/`recheck` 间显式迁移，收敛到
 * `released` 或 `refused`。状态只活在单次调用内，不持久化、不复用、不引入状态机框架。
 */
type AuthStage =
  | {
      stage: 'asking'
      verdict: Verdict
      reason: string
      confirm: ConfirmInfo
      policy: PolicyLike
      budget: number
      previous: RecheckSnapshot
      round: number
    }
  | { stage: 'recheck'; record: ConfirmedGrant; previous: RecheckSnapshot; round: number }
  | { stage: 'released'; record: ConfirmedGrant | null }
  | { stage: 'refused'; reason: string; decision: Verdict }

/** 由 confirm 裁决派生的结构化确认信息。 */
interface ConfirmInfo {
  ruleIds: string[]
  scope?: unknown
}

/** 门禁读取的审批缝隙形状（结构化边界）。 */
interface ApprovalLike {
  overrideOf?: (session: unknown) => unknown
  config?: { policy?: unknown }
  request?: (options: Record<string, unknown>) => Promise<unknown>
}

/** 独立的问题通道缝隙（结构化边界）。 */
interface UserQuestionsLike {
  ask?: (options: Record<string, unknown>) => Promise<unknown>
}

/** 最终守卫消费的已完成决策；`binding` 可选绑定调用身份（如自保护的削弱调用快照），
 * `notice` 表示该 allow 携带一份一次性确认通知，仅在最终守卫成功消费后才转给后执行通知。 */
interface CompletedDecision {
  kind: string
  reason?: string
  binding?: string
  notice?: ConfirmedGrant
}

/** 为后执行通知记录的已确认授予。 */
interface ConfirmedGrant {
  ruleIds: string[]
  scope?: unknown
  channel?: unknown
  policy?: unknown
}

/** 分析器成员的契约（门禁使用的子集）。 */
interface GateAnalyzer {
  analyze(unit: unknown, options: { signal?: AbortSignal; domainPacks?: readonly string[] }): Promise<unknown>
  dispose(): unknown
}

interface EffectiveConfig {
  readonly policy: PolicyLike
  readonly domainPacks: readonly string[]
}

interface GateDeps {
  analyzer: GateAnalyzer
  collectEvidence(analysis: unknown, options: Record<string, unknown>): Promise<unknown>
  decide(evidence: unknown, policy: PolicyLike): unknown
  renderDecision(verdict: unknown): unknown
  /** 读取本次调用生效的完整有效配置快照（策略 + 领域包集合）。门禁唯一的配置读取
   * 缝隙：分析、策略判定与审批后复查都消费同一快照；审批后复查再次调用以取得最新值
   *（热更新）。必填。快照须含非空策略对象与字符串数组 domainPacks，否则视为无效并
   * 失败关闭（不静默过滤、不放行）。 */
  readEffectiveConfig(): EffectiveConfig
  isProtectedPath(value: string, policy: unknown, platform: string): boolean
  /** 可选：由原始策略构造一次性只读保护匹配视图。注入后门禁每轮取证前用它构造绑定谓词；
   * 缺省时回退到 isProtectedPath。 */
  prepareProtection?(policy: unknown, platform: string): { matches(value: unknown): boolean }
  parsePatch?: (patch: string) => unknown
  diagnose?: (gaps: unknown[]) => unknown
  /** 单调、仅用于测量经过时间的时钟（毫秒）；默认 `performance.now`。注入可控时钟以减少测试脆弱。 */
  now?(): number
}

/** 携带可分析阶段的计划形态。 */
type AnalyzedPlan =
  ReturnType<typeof planExecution> extends Promise<infer P>
    ? Extract<P, { kind: 'command' } | { kind: 'structured' }>
    : never

/** 门禁使用的 Cordis 插件上下文子集（结构化边界）。 */
interface GateCtx extends DshCtx {
  effect(fn: () => unknown): unknown
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
  logger?: { warn?: (message: string) => void }
  tools: DshCtx['tools'] & { guard(fn: (execution: Execution) => unknown): unknown }
}

/**
 * 在一个插件 context 上安装门禁。
 *
 * @param ctx - Cordis 插件 context（拥有 `tools`、事件、effects）。
 * @param deps - 注入的流水线成员（lead 所有的契约）：
 *   - analyzer：带 analyze(unit, {signal}) → analysis 与 dispose() 的对象
 *   - collectEvidence(analysis, {policy, signal, workspaceRoot, fsProvider, isProtectedPath}) → evidence
 *   - decide(evidence, policy) → { kind:'allow'|'confirm'|'deny', ruleId?, ruleIds?, reason?, scope?, gaps? }
 *   - renderDecision(verdict) → string（净化后的固定区块文本）
 *   - readEffectiveConfig() → { policy, domainPacks }：本次调用生效的完整有效配置快照
 *     （非空策略对象 + 字符串数组领域包），同步读取、无修改；分析与判定消费同一快照，
 *     审批后复查再次读取以取得最新值。必填，无效快照失败关闭。
 *   - isProtectedPath(path) → boolean
 *   - parsePatch? (patch: string) → operations[] | Promise<operations[]> —— 官方风格
 *     解析器注入；失败降级为显式故障分析
 *   - diagnose? (gaps: array) → string|undefined —— 用于 gap 列表的净化诊断渲染器；
 *     缺失（或未提供结果）时使用内置的稳定文本
 */
export function installGate(
  ctx: GateCtx,
  deps: GateDeps,
): { completed: WeakMap<Execution, CompletedDecision>; lifetime: AbortController } {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('guardrails: installGate requires a dependency object')
  }
  for (const key of [
    'collectEvidence',
    'decide',
    'renderDecision',
    'readEffectiveConfig',
    'isProtectedPath',
  ] as const) {
    if (typeof deps[key] !== 'function') {
      throw new TypeError(`guardrails: installGate dependency "${key}" must be a function`)
    }
  }
  // 分析器是一个带两个独立成员的对象；分别校验它们。
  if (!deps.analyzer || typeof deps.analyzer !== 'object' || Array.isArray(deps.analyzer)) {
    throw new TypeError('guardrails: installGate dependency "analyzer" must be an object')
  }
  if (typeof deps.analyzer.analyze !== 'function') {
    throw new TypeError('guardrails: installGate dependency "analyzer.analyze" must be a function')
  }
  if (typeof deps.analyzer.dispose !== 'function') {
    throw new TypeError('guardrails: installGate dependency "analyzer.dispose" must be a function')
  }
  const { analyzer, collectEvidence, decide, renderDecision, readEffectiveConfig, isProtectedPath, prepareProtection } =
    deps
  const parsePatch = typeof deps.parsePatch === 'function' ? deps.parsePatch : undefined
  const diagnose = typeof deps.diagnose === 'function' ? deps.diagnose : undefined
  const now = typeof deps.now === 'function' ? deps.now : () => performance.now()

  /**
   * 本次调用的有效配置快照：策略与可选领域包集合一次读取，保证分析与判定消费同一
   * 快照。审批后复查再次调用它取得最新值，使调用期的配置变化（热更新）真正生效。
   * `readEffectiveConfig` 是必填依赖（安装期已校验），不存在回退路径。
   */
  function readEffective(): EffectiveConfig {
    const effective = readEffectiveConfig()
    if (!effective || typeof effective !== 'object' || Array.isArray(effective)) {
      throw new TypeError('guardrails: readEffectiveConfig must return an effective config object')
    }
    const { policy, domainPacks } = effective
    // 策略必须是非空普通对象；数组、null、布尔、数字、字符串、函数均不接受。
    if (typeof policy !== 'object' || policy === null || Array.isArray(policy) || Object.keys(policy).length === 0) {
      throw new TypeError('guardrails: readEffectiveConfig must return a non-empty policy object')
    }
    // 领域包必须是字符串数组；缺失、非数组或含非字符串条目均视为无效快照，不静默过滤。
    if (!Array.isArray(domainPacks) || !domainPacks.every((id) => typeof id === 'string')) {
      throw new TypeError('guardrails: readEffectiveConfig must return domainPacks as a string array')
    }
    return { policy, domainPacks }
  }

  /** 恰好属于本次调用的已完成决策；最终守卫的唯一来源。`binding` 可选携带调用身份快照，
   * 使自保护等一次性授权与最终分发消费共用同一记录，而非另立授权表。 */
  const completed = new WeakMap<Execution, CompletedDecision>()
  /**
   * 供后执行通知使用的已确认授予记录，以同一个 execution 对象为键。`completed` 无法保存它，
   * 因为最终守卫会在分发前消费并移除其条目。
   */
  const confirmationRecords = new WeakMap<Execution, ConfirmedGrant>()
  const lifetime = new AbortController()
  // Cordis 等待释放回调完成。先中止在途分析，避免宿主日志接收到含源码或路径的原始错误。
  ctx.effect(() => async () => {
    lifetime.abort(new Error('guardrails: plugin unloaded'))
    try {
      await analyzer.dispose()
    } catch {
      ctx.logger?.warn?.('guardrails: analyzer disposal failed')
    }
  })

  /**
   * 在单一闭失败规则 id `execution.check-failed`（规则模型 rule catalog）之下生成稳定故障裁决：
   * 门禁故障本身绝不是目录中的规则 id。具体故障码与阶段保留在 reason 文本中，使拒绝仍可诊断；
   * 原始命令文本与参数绝不进入 reason。可选的 diagnose 成员接收 gap 列表并可细化 reason。
   */
  function fault(code: string, detail: unknown, gaps: unknown[] = [{ code }]): Verdict {
    const list = Array.isArray(gaps) ? gaps : [{ code }]
    let rendered: unknown
    try {
      rendered = diagnose?.(list)
    } catch {
      rendered = undefined
    }
    const body = typeof rendered === 'string' && rendered.length > 0 ? rendered : detail
    const gapCodes = [
      ...new Set(
        list
          .map((gap) => (gap as { code?: unknown } | null | undefined)?.code)
          .filter((value) => typeof value === 'string' && value !== ''),
      ),
    ]
    return {
      kind: 'deny',
      ruleId: CHECK_FAILED_RULE,
      reason: `execution.check-failed (stage ${code}): ${String(body)}`,
      trigger: `check failure: ${code}${gapCodes.length > 0 ? `; codes: ${(gapCodes as string[]).join(',')}` : ''}`,
      fault: true,
    }
  }

  /** 授权生命周期拒绝路径的稳定故障裁决（同样归一到 `execution.check-failed`）。 */
  function cancelledDecision(): Verdict {
    return fault('ANALYSIS_CANCELLED', 'invocation cancelled before dispatch.')
  }
  /** 批准后范围/操作/证据发生变化的稳定故障裁决（需求 R-09 的绑定语义）。 */
  function scopeChangedDecision(): Verdict {
    return fault(
      'GUARD_SCOPE_CHANGED',
      'the confirmed scope, analyzed operations, or target set changed between approval and dispatch (script contents or manifest may have changed); invocation refused. Re-issue a fresh invocation with the current, verified scope.',
    )
  }

  /** 对注入裁决做封闭联合归一化。 */
  function normalizeVerdict(candidate: unknown): Verdict {
    if (!candidate || typeof candidate !== 'object') {
      return fault('GUARD_DECISION_INVALID', 'the policy decision was not a verdict object; invocation refused.')
    }
    const verdict = candidate as Verdict
    if (verdict.kind === 'allow') return verdict
    if (verdict.kind === 'confirm') {
      // 没有任何 scope 的确认是不合格的（需求 R-09）：予以拒绝，而不是请用户批准一个未列出的范围。
      if (verdict.scope === undefined) {
        return fault('GUARD_CONFIRM_UNSCOPED', 'a confirmation arrived without a concrete scope; invocation refused.')
      }
      return verdict
    }
    if (verdict.kind === 'deny') return verdict
    return fault('GUARD_DECISION_INVALID', 'the policy decision used an unknown kind; invocation refused.')
  }

  /** 把一条裁决一次性渲染为净化文本；失败即为有界故障。 */
  function renderVerdict(verdict: Verdict): Verdict {
    let reason: unknown
    try {
      reason = renderDecision(verdict)
    } catch {
      reason = undefined
    }
    if (typeof reason !== 'string' || reason.length === 0) {
      return fault('GUARD_RENDER_FAILED', 'the decision renderer failed; invocation refused.')
    }
    // `fault: false` 标记一个已经是渲染后固定区块的决策。
    return { ...verdict, reason, fault: false }
  }

  /** 一次性渲染原始门禁故障，使 Trigger/Effect/Next（含 STAGE_META）到达调用方；
   * 已渲染的决策原样透传。 */
  function renderFaultIfNeeded(denial: Verdict | undefined): Verdict | undefined {
    return denial?.fault === true ? renderVerdict(denial) : denial
  }

  /** 用于比较的确定性键；无法序列化的值比较为不相等。 */
  function stableKey(value: unknown, seen: WeakSet<object> = new WeakSet()): string {
    if (value === undefined) return 'undefined'
    if (value === null || typeof value !== 'object') {
      try {
        return JSON.stringify(value) ?? String(value)
      } catch {
        return 'unserializable'
      }
    }
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    try {
      if (Array.isArray(value)) return `[${value.map((entry) => stableKey(entry, seen)).join(',')}]`
      const entries = Object.keys(value)
        .sort()
        .map((key) => `${stableKey(key, seen)}:${stableKey((value as Record<string, unknown>)[key], seen)}`)
      return `{${entries.join(',')}}`
    } catch {
      return 'unserializable'
    } finally {
      seen.delete(value)
    }
  }

  /**
   * 一次分析的语义身份：其状态加上每个操作与目标。当动作、目标路径、上下文（域与
   * cwd）、递归、preview 与 condition 全部匹配时，两次分析一致。
   */
  function analysisSemantics(analysis: unknown): string {
    if (!analysis || typeof analysis !== 'object') return 'missing'
    const typed = analysis as { status?: unknown; operations?: unknown }
    const operations = Array.isArray(typed.operations) ? typed.operations : []
    return stableKey({
      status: typed.status,
      operations: operations.map((operation) => {
        const op = operation as
          | {
              action?: unknown
              context?: unknown
              target?: unknown
              recursive?: unknown
              preview?: unknown
              condition?: unknown
            }
          | null
          | undefined
        return {
          action: op?.action,
          context: op?.context,
          target: op?.target,
          recursive: op?.recursive,
          preview: op?.preview,
          condition: op?.condition,
        }
      }),
    })
  }

  /**
   * 可比较的 scope/目标版本。非空的 inventory fingerprint 是两侧的权威版本；空或缺失的
   * fingerprint 绝不算作稳定版本（不会对受保护路径产生错误授权），因此决策 scope 只在两个
   * 确认之间比较。没有 fingerprint 可比较的 kind 变化（confirm → allow）不算 scope 变化。
   */
  function scopeChanged(
    beforeVerdict: Verdict,
    afterVerdict: Verdict,
    beforeEvidence: unknown,
    afterEvidence: unknown,
  ): boolean {
    const fingerprintOf = (evidence: unknown): unknown =>
      (evidence as { inventory?: { fingerprint?: unknown } } | null | undefined)?.inventory?.fingerprint
    const fingerprintBefore = fingerprintOf(beforeEvidence)
    const fingerprintAfter = fingerprintOf(afterEvidence)
    const versionedBefore = typeof fingerprintBefore === 'string' && fingerprintBefore.length > 0
    const versionedAfter = typeof fingerprintAfter === 'string' && fingerprintAfter.length > 0
    if (versionedBefore !== versionedAfter || (versionedBefore && fingerprintBefore !== fingerprintAfter)) return true
    if (
      beforeVerdict?.kind === 'confirm' &&
      afterVerdict?.kind === 'confirm' &&
      ruleSignature(beforeVerdict) === ruleSignature(afterVerdict)
    ) {
      return stableKey(beforeVerdict.scope) !== stableKey(afterVerdict.scope)
    }
    return false
  }

  function ruleSignature(verdict: Verdict | null | undefined): string {
    const ids = Array.isArray(verdict?.ruleIds) ? [...verdict!.ruleIds!].map(String).sort() : []
    return `${typeof verdict?.ruleId === 'string' ? verdict.ruleId : ''}|${ids.join(',')}`
  }

  /** 有界询问预算：有限、有上限；旧式 0 选择有界默认值。 */
  function askBudget(policy: PolicyLike | null | undefined): number {
    const value = policy?.askTimeoutMs
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.min(Math.floor(value), ASK_TIMEOUT_MAX)
    }
    return DEFAULT_ASK_TIMEOUT_MS
  }

  /** 为封闭审批结果联合提供的稳定、净化拒绝文本。结果码保留在 reason 文本中；
   * 它不是目录规则 id。每段文本都明确说明未执行任何操作。 */
  const APPROVAL_DENIALS = {
    timeoutTargets:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Re-issue the call with fewer, literal targets if the operation is still needed.',
    timeoutCredentialRead:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Ask the user to open the file and paste a redacted excerpt, or use credential injection/environment variables instead.',
    timeoutCredentialMutate:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Ask the user to make the change manually; agent tools must not modify credential files.',
    timeoutOther:
      'APPROVAL_TIMEOUT: No confirmation arrived within the wait; nothing was executed. Re-run it when the user can respond, or handle it manually.',
    rejected:
      'APPROVAL_REJECTED: The user rejected this confirmation; nothing was executed. Do not retry the same call; ask the user which alternative they prefer (a narrower scope, or a manual run).',
    cancelled:
      'APPROVAL_CANCELLED: The call was cancelled before any decision; nothing was executed. Re-issue it when it is still needed.',
    unavailable:
      'APPROVAL_UNAVAILABLE: No confirmation UI is available in this environment; nothing was executed. Retry from a desktop or Web session, or run the operation manually.',
    failed:
      'APPROVAL_FAILED: The confirmation could not be completed (internal error); nothing was executed. Retry once; if it repeats, run the operation manually or ask the user to confirm from another session.',
    budget:
      'APPROVAL_TIMEOUT: The first prompt used up the confirmation time limit, so the changed scope could not be re-confirmed; nothing was executed. Re-issue the call to start a fresh confirmation.',
    policyNever:
      'APPROVAL_POLICY_NEVER: Approval prompts are disabled for this session and the plugin setting alwaysAsk is off; nothing was executed. Ask the user to enable prompts or run the operation manually.',
    delegated:
      'APPROVAL_DELEGATED: This operation runs in a delegated subagent session, which cannot ask the user; nothing was executed. Re-run it from the parent session.',
  }

  /** 超时文案取决于已确认的目标族（三路，凭据拆分为读取/修改）。 */
  function timeoutReasonFor(ruleIds: unknown): string {
    const ids = Array.isArray(ruleIds) ? ruleIds.map(String) : []
    if (ids.some((id) => id.startsWith('data.delete.') || id.startsWith('data.move.'))) {
      return APPROVAL_DENIALS.timeoutTargets
    }
    const credentials = ids.filter((id) => id.startsWith('credential.'))
    if (credentials.length > 0) {
      return credentials.includes('credential.file.mutate')
        ? APPROVAL_DENIALS.timeoutCredentialMutate
        : APPROVAL_DENIALS.timeoutCredentialRead
    }
    return APPROVAL_DENIALS.timeoutOther
  }

  /** 用于区分“等待被取消”与通道结果的哨兵。 */
  const CANCELLED = Symbol('guardrails-ask-cancelled')

  /**
   * 单次调用的有效宿主审批策略，失败关闭地读取：不可读的策略按 `never` 计，使门禁绝不会
   * 静默授予。优先级与官方缝隙一致：会话覆盖，然后配置默认值。
   */
  function readApprovalState(execution: Execution): {
    approval: ApprovalLike | undefined
    policyName: 'never' | 'ask'
  } {
    let approval: ApprovalLike | undefined
    try {
      approval = ctx.get('approval') as ApprovalLike | undefined
    } catch {
      approval = undefined
    }
    let policyName: 'never' | 'ask' = 'never'
    try {
      const session = execution?.agent?.session
      const override = approval && typeof approval.overrideOf === 'function' ? approval.overrideOf(session) : undefined
      const configured = approval?.config?.policy
      policyName = (override ?? configured ?? 'ask') === 'never' ? 'never' : 'ask'
    } catch {
      policyName = 'never'
    }
    // 缺失的缝隙根本没有审批通道；将其记为 "never"。
    if (!approval) policyName = 'never'
    return { approval, policyName }
  }

  /** 获取可选服务，且不让 provider 查找抛出。 */
  function optionalService(key: string): unknown {
    try {
      return ctx.get(key)
    } catch {
      return undefined
    }
  }

  /** 从一个回答批次中取出 guardrails 问题被选中的标签。只有 id 完全匹配的条目才作数；
   * 其他一律视为未回答。 */
  function selectedLabels(answer: unknown, id: string): string[] {
    const answers = (answer as { answers?: unknown } | null | undefined)?.answers
    if (!Array.isArray(answers)) return []
    const item = (answers as { id?: unknown; selected?: unknown }[]).find((entry) => entry && entry.id === id)
    const selected = item?.selected
    return Array.isArray(selected) ? selected.filter((label): label is string => typeof label === 'string') : []
  }

  /** 把一个问题通道异常映射到封闭的拒绝码上。 */
  function questionFailureReason(error: unknown): string {
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
    if (code === 'DELEGATED_CALLER') return APPROVAL_DENIALS.delegated
    if (code === 'NO_PROVIDER' || code === 'CALLER_NOT_LIVE') return APPROVAL_DENIALS.unavailable
    if (code === 'ASK_ABORTED') return APPROVAL_DENIALS.cancelled
    return APPROVAL_DENIALS.failed
  }

  /**
   * 共享的有界等待：串联 `baseSignals`、一个自有定时器与一个取消哨兵；`run(signal)` 执行
   * 通道调用。定时器优先于并发的中止，使预算到期被报告为超时，并按已确认目标族选择文案。
   * 通道异常会重新抛给调用方，由调用方负责码映射。
   */
  async function runBoundedAsk(
    run: (signal: AbortSignal) => Promise<AskOutcome>,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    timeoutReason?: string,
  ): Promise<AskOutcome> {
    const timeoutText = timeoutReason ?? APPROVAL_DENIALS.timeoutOther
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      ...baseSignals.filter((value): value is AbortSignal => Boolean(value)),
    ])
    let timedOut = false
    const timer = setTimeout(
      () => {
        timedOut = true
        controller.abort()
      },
      Math.max(1, waitMs),
    )
    let stop!: () => void
    const cancelled = new Promise<typeof CANCELLED>((resolve) => {
      stop = () => resolve(CANCELLED)
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    })
    try {
      const result = await Promise.race([run(signal), cancelled])
      if (timedOut) return { granted: false, reason: timeoutText }
      if (result === CANCELLED) return { granted: false, reason: APPROVAL_DENIALS.cancelled }
      return result
    } catch (error) {
      if (timedOut) return { granted: false, reason: timeoutText }
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  }

  /** 既有的官方 approval.request 路径（映射不变）。 */
  async function askViaApproval(
    execution: Execution,
    reason: string,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    approval: ApprovalLike,
    confirmInfo: ConfirmInfo,
  ): Promise<Grant> {
    if (typeof approval.request !== 'function' || !execution.agent) {
      return { granted: false, reason: APPROVAL_DENIALS.unavailable }
    }
    // 宿主卡片得到与问题通道相同的人类单段文案；`reason` 仍是面向审计/模型的固定区块。
    const displayReason = displayReasonOf(confirmInfo)
    const timeoutReason = timeoutReasonFor(confirmInfo?.ruleIds)
    try {
      const result = await runBoundedAsk(
        async (signal) => {
          const outcome = await approval.request!({
            agent: execution.agent,
            toolName: execution.name,
            callId: execution.callId,
            reason,
            ...(displayReason ? { displayReason } : {}),
            signal,
          })
          if (outcome === 'allowed-once') return { granted: true }
          if (outcome === 'rejected') return { granted: false, reason: APPROVAL_DENIALS.rejected }
          if (outcome === 'cancelled') return { granted: false, reason: APPROVAL_DENIALS.cancelled }
          if (outcome === 'unavailable') return { granted: false, reason: APPROVAL_DENIALS.unavailable }
          // 封闭词表：未知结果绝不读作授予。
          return { granted: false, reason: APPROVAL_DENIALS.failed }
        },
        waitMs,
        baseSignals,
        timeoutReason,
      )
      return result.granted ? { ...result, channel: 'approval', policy: 'ask' } : result
    } catch {
      return { granted: false, reason: APPROVAL_DENIALS.failed }
    }
  }

  /** 独立交互问题通道：一个审批形态的问题。 */
  async function askViaQuestions(
    execution: Execution,
    reason: string,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    userQuestions: UserQuestionsLike,
    confirmInfo: ConfirmInfo,
    policyName: string,
  ): Promise<Grant> {
    const approveLabel = 'Allow once'
    const rejectLabel = 'Reject'
    const id = 'guardrails-confirm'
    const ruleIds = Array.isArray(confirmInfo?.ruleIds) ? confirmInfo.ruleIds : []
    // 结构化 Scope 直接来自 Decision：卡片由它渲染，绝不从（仅显示、可能被截断的）固定区块重新解析。
    const scope = confirmInfo?.scope
    const summary = confirmSummary(scope, ruleIds)
    const timeoutReason = timeoutReasonFor(ruleIds)
    try {
      const result = await runBoundedAsk(
        async (signal) => {
          const answer = await userQuestions.ask!({
            questions: [
              {
                id,
                question: 'Allow this operation once?',
                // 顶层 detail 是给不读取 intent.display 的客户端所用的单段英文回退。
                detail: summary.en,
                options: [{ label: approveLabel }, { label: rejectLabel }],
                intent: {
                  kind: 'approval',
                  approve: approveLabel,
                  reject: rejectLabel,
                  display: {
                    question: { en: 'Allow this operation once?', zh: '是否允许本次操作？（仅本次）' },
                    detail: { en: summary.en, zh: summary.zh },
                    approve: { en: approveLabel, zh: '允许一次' },
                  },
                },
              },
            ],
            agent: execution.agent,
            signal,
          })
          if (selectedLabels(answer, id).includes(approveLabel)) return { granted: true }
          // 拒绝、空或格式不良的回答都是真实拒绝，绝不是授予。
          return { granted: false, reason: APPROVAL_DENIALS.rejected }
        },
        waitMs,
        baseSignals,
        timeoutReason,
      )
      return result.granted ? { ...result, channel: 'question', policy: policyName } : result
    } catch (error) {
      return { granted: false, reason: questionFailureReason(error) }
    }
  }

  /**
   * 一次插件自有的有界询问（DSR-016）：选择通道，然后在审批预算、调用方 signal 与生命周期
   * 串联的情况下最多等待 `waitMs`。预算、封闭的“未知绝不授予”映射与一次性语义在两个通道上
   * 完全一致。
   */
  async function askOnce(
    execution: Execution,
    reason: string,
    waitMs: number,
    baseSignals: (AbortSignal | undefined | null | false)[],
    policy: PolicyLike,
    confirmInfo: ConfirmInfo,
  ): Promise<Grant> {
    const { approval, policyName } = readApprovalState(execution)
    // 只要其策略允许询问，官方审批缝隙就拥有决策权。
    if (approval && policyName !== 'never') {
      return askViaApproval(execution, reason, waitMs, baseSignals, approval, confirmInfo)
    }
    // 策略 "never"（或缺失审批缝隙）：在启用时通过独立交互问题通道询问。拒绝码区分
    // 显式设置与缺少应答应/agent 两种情况。
    const userQuestions = optionalService('userQuestions') as UserQuestionsLike | null | undefined
    if (policy?.alwaysAsk === true && userQuestions && typeof userQuestions.ask === 'function' && execution.agent) {
      return askViaQuestions(execution, reason, waitMs, baseSignals, userQuestions, confirmInfo, policyName)
    }
    // 显式/默认关闭的设置属于配置拒绝；在询问已启用时缺少应答应属于环境限制（无确认 UI）。
    if (policy?.alwaysAsk !== true) return { granted: false, reason: APPROVAL_DENIALS.policyNever }
    return { granted: false, reason: APPROVAL_DENIALS.unavailable }
  }

  /**
   * 普通审批与自保护共用等待时限和复查流程。范围变化时拒绝，仅确认规则变化时可在剩余时间内再询问一次。
   * 放行结果携带确认记录，只有最终守卫消费本次授权后，才允许在执行成功时发送通知。
   */
  async function runAuthorization(
    execution: Execution,
    decideFirst: () => Promise<InitialDecision>,
    recheck: (signal: AbortSignal, snapshot: EffectiveConfig) => Promise<RecheckOutcome>,
  ): Promise<AuthOutcome> {
    let initial: InitialDecision
    try {
      initial = await decideFirst()
    } catch {
      return {
        kind: 'deny',
        reason: 'analysis failed; invocation refused.',
        decision: fault(
          'ANALYSIS_UNAVAILABLE',
          'official syntax or target analysis failed; invocation refused. Check parser availability and valid syntax.',
        ),
      }
    }
    if (initial.kind === 'allow') return { kind: 'allow', record: null }
    if (initial.kind === 'deny') return { kind: 'deny', reason: initial.reason, decision: initial.decision }

    // 授权等待的 elapsed 起点：首次询问之前（不含分析取证）。
    const startedAt = now()
    // 总等待预算单调收紧：初始为首次配置的预算；每次观察到新的有效配置只允许取更小值
    // （tightenedCeiling = min(已收紧值, 新配置预算)）。一旦某轮收紧，后续配置变大也绝不回宽，
    // 避免中途扩大预算掩盖失败，也避免复查/再询问按放大后的预算等待过久。
    let tightenedCeiling = askBudget(initial.policy)
    const tighten = (latestPolicy: PolicyLike): number => {
      tightenedCeiling = Math.min(tightenedCeiling, askBudget(latestPolicy))
      return tightenedCeiling
    }
    // 剩余可用等待时长（以当前已收紧的上限计）；负值表示总预算已耗尽（到期不得放行）。
    const remainingOf = (latestPolicy: PolicyLike): number => tighten(latestPolicy) - (now() - startedAt)
    let stage: AuthStage = {
      stage: 'asking',
      verdict: initial.verdict,
      reason: initial.reason,
      confirm: initial.confirm,
      policy: initial.policy,
      budget: tightenedCeiling,
      previous: { analysis: initial.analysis, evidence: initial.evidence, verdict: initial.verdict },
      round: 1,
    }
    while (true) {
      const current: AuthStage = stage
      switch (current.stage) {
        case 'released': {
          // 通知凭据不在授权状态登记，而是随返回值交给预执行，绑到 completed；
          // 只有最终守卫成功消费该 allow 时才转给后执行通知（见 guard/post-execute）。
          return { kind: 'allow', record: current.record }
        }
        case 'refused': {
          return { kind: 'deny', reason: current.reason, decision: current.decision }
        }
        case 'asking': {
          const grant = await askOnce(
            execution,
            current.reason,
            current.budget,
            [lifetime.signal, execution.signal],
            current.policy,
            current.confirm,
          )
          if (!grant.granted) {
            const decision = renderVerdict({ ...current.verdict, kind: 'deny', reason: grant.reason })
            stage = { stage: 'refused', reason: grant.reason, decision }
            break
          }
          // 授予只对本次调用有效；授予后立即取消/卸载不得重新激活。
          if (lifetime.signal.aborted || execution.signal?.aborted) {
            stage = { stage: 'refused', reason: APPROVAL_DENIALS.cancelled, decision: cancelledDecision() }
            break
          }
          stage = {
            stage: 'recheck',
            record: {
              ruleIds: current.confirm.ruleIds,
              scope: current.confirm.scope,
              channel: grant.channel,
              policy: grant.policy,
            },
            previous: current.previous,
            round: current.round,
          }
          break
        }
        case 'recheck': {
          const record: ConfirmedGrant = current.record
          // 等待批准期间配置可能已收紧。先取得当前快照，再用同一份策略设定计时器并复查。
          let snapshot: EffectiveConfig
          try {
            snapshot = readEffective()
          } catch {
            stage = {
              stage: 'refused',
              reason: APPROVAL_DENIALS.failed,
              decision: fault('CONFIG_UNAVAILABLE', 'effective configuration is unavailable during re-check.'),
            }
            break
          }
          const remainingForRecheck = remainingOf(snapshot.policy)
          if (remainingForRecheck <= 0) {
            stage = {
              stage: 'refused',
              reason: APPROVAL_DENIALS.budget,
              decision: fault('GUARD_RECHECK_BUDGET', 'the confirmation wait expired before the re-check could run.'),
            }
            break
          }
          const recheckController = new AbortController()
          const recheckSignal = AbortSignal.any(
            [recheckController.signal, lifetime.signal, execution.signal].filter((value): value is AbortSignal =>
              Boolean(value),
            ),
          )
          let recheckTimer: ReturnType<typeof setTimeout> | undefined
          let outcome: RecheckOutcome
          try {
            const interrupted = new Promise<RecheckOutcome>((resolve) => {
              recheckSignal.addEventListener(
                'abort',
                () =>
                  resolve({
                    kind: lifetime.signal.aborted || execution.signal?.aborted ? 'aborted' : 'budget',
                  }),
                { once: true },
              )
            })
            recheckTimer = setTimeout(
              () => recheckController.abort(new Error('re-check budget expired')),
              remainingForRecheck,
            )
            outcome = await Promise.race([recheck(recheckSignal, snapshot), interrupted])
          } catch {
            outcome = {
              kind: 'faulted',
              decision: fault('GUARD_RECHECK_FAILED', 'the post-approval re-check failed; invocation refused.'),
            }
          } finally {
            if (recheckTimer) clearTimeout(recheckTimer)
            recheckController.abort()
          }
          if (outcome.kind === 'aborted') {
            stage = { stage: 'refused', reason: APPROVAL_DENIALS.cancelled, decision: cancelledDecision() }
            break
          }
          if (outcome.kind === 'budget') {
            stage = {
              stage: 'refused',
              reason: APPROVAL_DENIALS.budget,
              decision: fault('GUARD_RECHECK_BUDGET', 'the re-check exceeded the remaining confirmation wait.'),
            }
            break
          }
          // 复查可能在运行中被卸载/取消：放行判定前再校验一次生命周期与调用信号仍然有效。
          if (lifetime.signal.aborted || execution.signal?.aborted) {
            stage = { stage: 'refused', reason: APPROVAL_DENIALS.cancelled, decision: cancelledDecision() }
            break
          }
          if (outcome.kind === 'changed') {
            stage = {
              stage: 'refused',
              reason: 'confirmed scope changed after approval',
              decision: scopeChangedDecision(),
            }
            break
          }
          if (outcome.kind === 'faulted') {
            stage = { stage: 'refused', reason: 're-check could not plan the invocation', decision: outcome.decision }
            break
          }
          const verdict = outcome.verdict
          if (verdict.kind === 'deny') {
            const rendered = renderVerdict(verdict)
            stage = { stage: 'refused', reason: rendered.reason as string, decision: rendered }
            break
          }
          if (analysisSemantics(current.previous.analysis) !== analysisSemantics(outcome.analysis)) {
            stage = {
              stage: 'refused',
              reason: 'analyzed operations changed after approval',
              decision: scopeChangedDecision(),
            }
            break
          }
          if (scopeChanged(current.previous.verdict, verdict, current.previous.evidence, outcome.evidence)) {
            stage = {
              stage: 'refused',
              reason: 'confirmed scope changed after approval',
              decision: scopeChangedDecision(),
            }
            break
          }
          if (verdict.kind === 'allow') {
            // 到期不得放行：复查本身可能耗掉总预算，放行前必须校验总时限仍有余量。
            if (remainingOf(outcome.policy) <= 0) {
              stage = {
                stage: 'refused',
                reason: APPROVAL_DENIALS.budget,
                decision: renderVerdict({ ...verdict, kind: 'deny', reason: APPROVAL_DENIALS.budget }),
              }
              break
            }
            stage = { stage: 'released', record }
            break
          }
          // 仍是确认：规则签名不变即视为与已授予的一次性确认一致；否则在预算内再询问。
          if (ruleSignature(current.previous.verdict) === ruleSignature(verdict)) {
            if (remainingOf(outcome.policy) <= 0) {
              stage = {
                stage: 'refused',
                reason: APPROVAL_DENIALS.budget,
                decision: renderVerdict({ ...verdict, kind: 'deny', reason: APPROVAL_DENIALS.budget }),
              }
              break
            }
            stage = { stage: 'released', record }
            break
          }
          if (current.round === 2) {
            stage = {
              stage: 'refused',
              reason: 'a further changed confirmation appeared after the bounded re-approval',
              decision: fault(
                'GUARD_REAPPROVAL_UNRESOLVED',
                'a further changed confirmation appeared after the bounded re-approval; invocation refused. Re-issue a fresh invocation to confirm the current scope.',
              ),
            }
            break
          }
          // 再询问剩余预算：总等待以上限封顶，热更新配置只可收紧，扣除已耗时（单调时钟）。
          const remaining = remainingOf(outcome.policy)
          if (remaining <= 0) {
            stage = {
              stage: 'refused',
              reason: APPROVAL_DENIALS.budget,
              decision: renderVerdict({ ...verdict, kind: 'deny', reason: APPROVAL_DENIALS.budget }),
            }
            break
          }
          const reAsk = renderVerdict(verdict)
          if (reAsk.kind === 'deny') {
            stage = { stage: 'refused', reason: reAsk.reason as string, decision: reAsk }
            break
          }
          stage = {
            stage: 'asking',
            verdict,
            reason: reAsk.reason as string,
            confirm: { ruleIds: ruleIdsOf(verdict), scope: verdict.scope },
            policy: outcome.policy,
            budget: remaining,
            previous: { analysis: outcome.analysis, evidence: outcome.evidence, verdict },
            round: 2,
          }
          break
        }
      }
    }
  }

  /**
   * 最小自保护。会削弱、禁用、移除或替换 dsh-guardrails 自身的 `plugin_manager` 调用
   * 在此解析，位于分析流水线之前，且独立于所有配置开关：
   *   - 存在人类通道 → 一次有界的一次性确认；只有 `allowed-once` 才释放这一次调用；
   *   - 无人类通道（无头 / 委派 / approval 为 `never` 且 alwaysAsk 关闭）→ 以既有 APPROVAL_*
   *     归因失败关闭地拒绝。
   * 它复用 DSR-016/034 的有界询问（经统一的调用级授权生命周期），绝不读取 `policy.rules`
   * 或 `allowOnce`，因此任何 preset 或覆盖都无法放松或绕过它。
   */
  async function handleSelfProtect(
    execution: Execution,
    hit: SelfProtectHit,
  ): Promise<{ kind: 'allow'; record?: ConfirmedGrant; identity: string } | { kind: 'deny'; reason: string }> {
    // 批准时即捕获真实语义身份（来自当前调用参数，与预执行分类同一来源）。该值随后穿过返回值
    // 交给预执行绑定到 completed，绝不在 await 之后重新自 execution.arguments 取值（避免 TOCTOU）。
    // hit 已在预执行由同一参数归类为削弱调用，故身份应非 null；防御性地在异常时不放行。
    const approvedIdentity = selfProtectIdentity(execution.arguments)
    if (approvedIdentity === null) return { kind: 'deny', reason: APPROVAL_DENIALS.failed }
    let policy: PolicyLike
    try {
      policy = readEffective().policy
    } catch {
      // 有效配置不可读：失败关闭，绝不放行自保护的削弱调用。
      return { kind: 'deny', reason: APPROVAL_DENIALS.failed }
    }
    const decideFirst = async (): Promise<InitialDecision> => {
      const verdict: Verdict = {
        kind: 'confirm',
        ruleId: hit.ruleId,
        ruleIds: [hit.ruleId],
        reason: hit.reason,
        trigger: hit.trigger,
        scope: hit.scope,
      }
      const askVerdict = renderVerdict(verdict)
      if (askVerdict.kind === 'deny') {
        return { kind: 'deny', reason: askVerdict.reason as string, decision: askVerdict }
      }
      return {
        kind: 'confirm',
        verdict,
        reason: askVerdict.reason as string,
        confirm: { ruleIds: [hit.ruleId], scope: hit.scope },
        policy,
        analysis: undefined,
        evidence: undefined,
      }
    }
    // 自保护没有可分析的目标，但复查必须：① 使用驱动在复查开始前读取的最新有效配置快照
    // （不沿用初始 policy，也不编造 {} 兜底）；② 重新归类当前调用，按真实语义身份（动作 + 包/版本）
    // 与批准时捕获的 approvedIdentity 比对，批准后若已不是同一次削弱操作即拒绝。
    const recheck = async (recheckSignal: AbortSignal, snapshot: EffectiveConfig): Promise<RecheckOutcome> => {
      if (recheckSignal.aborted || lifetime.signal.aborted || execution.signal?.aborted) return { kind: 'aborted' }
      const liveIdentity = selfProtectIdentity(execution.arguments)
      if (liveIdentity === null || liveIdentity !== approvedIdentity) return { kind: 'changed' }
      return {
        kind: 'verdict',
        analysis: undefined,
        evidence: undefined,
        verdict: { kind: 'allow' },
        policy: snapshot.policy,
      }
    }
    const outcome = await runAuthorization(execution, decideFirst, recheck)
    if (outcome.kind === 'allow')
      return { kind: 'allow', record: outcome.record ?? undefined, identity: approvedIdentity }
    return { kind: 'deny', reason: outcome.reason }
  }

  /**
   * evidence 成员接收实际挂载的 FsProvider（ctx.get('fs')）并直接调用其官方方法：
   * resolve(raw, { cwd, signal })、stat(target, signal)、displayPath/targetKey。
   * 门禁将其原样透传；evidence 成员与 provider 之间没有任何包装层。
   */

  /** 通过 lead 解码器暴露 partial/fault 分析的 gap 诊断。 */
  function noteAnalysisGaps(analysis: unknown): void {
    if (!analysis || typeof analysis !== 'object') return
    const typed = analysis as { status?: unknown; gaps?: unknown }
    if (typed.status !== 'partial' && typed.status !== 'fault') return
    if (!diagnose) return
    try {
      const text = diagnose(Array.isArray(typed.gaps) ? typed.gaps : [])
      if (typeof text === 'string' && text.length > 0) {
        ctx.logger?.warn?.(`guardrails: ${text}`)
      }
    } catch {
      // 诊断绝不影响裁决的方向。
    }
  }

  /** 针对一个 signal、策略与领域包集合，为一个计划运行一次分析。 */
  async function analyzePlan(
    execution: Execution,
    plan: AnalyzedPlan,
    { signal, policy, domainPacks }: { signal: AbortSignal; policy: PolicyLike; domainPacks: readonly string[] },
  ): Promise<{ analysis: unknown; evidence: unknown }> {
    const analysis =
      plan.kind === 'command' ? await analyzer.analyze(plan.unit, { signal, domainPacks }) : plan.analysis
    noteAnalysisGaps(analysis)
    // 每轮取证前用本轮策略构造一次只读保护匹配视图，经既有 isProtectedPath 注入口传入绑定谓词，
    // 逐路径复用（避免热路径重复规范化）。复查时使用最新策略重新构造，取得热更新。宿主未注入
    // 工厂时回退到注入的 isProtectedPath，互不影响、绝不丢失匹配。
    const protectedMatcher = prepareProtection
      ? (() => {
          const view = prepareProtection(policy, process.platform)
          return (value: string): boolean => view.matches(value)
        })()
      : isProtectedPath
    const evidence = await collectEvidence(analysis, {
      policy,
      signal,
      workspaceRoot: workspaceRootOf(ctx, execution),
      fsProvider: ctx.get('fs'),
      isProtectedPath: protectedMatcher,
    })
    return { analysis, evidence }
  }

  /**
   * 为一次必需执行准备首次「分析取证 + 策略判定」，随后交给统一的调用级授权生命周期：
   * 需要确认时由 `runAuthorization` 完成审批、强制复查与一次性授予。绝不抛出。
   */
  async function analyzeRequired(
    execution: Execution,
    firstPlan: AnalyzedPlan,
  ): Promise<{ kind: 'allow'; record?: ConfirmedGrant } | { kind: 'deny'; decision: Verdict }> {
    let policy: PolicyLike
    let domainPacks: readonly string[]
    try {
      ;({ policy, domainPacks } = readEffective())
    } catch {
      // 有效配置不可读：失败关闭，绝不放行。
      return {
        kind: 'deny',
        decision: fault('CONFIG_UNAVAILABLE', 'effective configuration is unavailable; invocation refused.'),
      }
    }
    const signal = AbortSignal.any(
      [lifetime.signal, execution.signal].filter((value): value is AbortSignal => Boolean(value)),
    )

    const decideFirst = async (): Promise<InitialDecision> => {
      const first = await analyzePlan(execution, firstPlan, { signal, policy, domainPacks })
      const verdict = normalizeVerdict(decide(first.evidence, policy))
      if (verdict.kind === 'allow') return { kind: 'allow' }
      if (verdict.kind === 'deny') {
        const rendered = renderVerdict(verdict)
        return { kind: 'deny', reason: rendered.reason as string, decision: rendered }
      }
      const askReason = renderVerdict(verdict)
      if (askReason.kind === 'deny') return { kind: 'deny', reason: askReason.reason as string, decision: askReason }
      return {
        kind: 'confirm',
        verdict,
        reason: askReason.reason as string,
        confirm: { ruleIds: ruleIdsOf(verdict), scope: verdict.scope },
        policy,
        analysis: first.analysis,
        evidence: first.evidence,
      }
    }

    // 批准后完整复查：重新规划（重读 manifest）、重新分析（重读脚本源码）、重新取证、重新裁决。
    // 配置由驱动在复查开始前读取一次并作为快照传入（与复查等待计时使用同一份），此处不再二次读取。
    // 任何一步失败都交由驱动收敛为有界拒绝，绝不静默继续。复查接收驱动传入的 signal（含剩余总预算
    // 与调用/卸载约束），并把它并入分析信号，使永不返回的分析/取证能被及时中止。
    const recheck = async (recheckSignal: AbortSignal, snapshot: EffectiveConfig): Promise<RecheckOutcome> => {
      const { policy: revisitPolicy, domainPacks: revisitDomainPacks } = snapshot
      const revisitSignal = AbortSignal.any(
        [recheckSignal, lifetime.signal, execution.signal].filter((value): value is AbortSignal => Boolean(value)),
      )
      if (revisitSignal.aborted) return { kind: 'aborted' }
      const revisitPlan = await planExecution(ctx, execution, { parsePatch })
      if (revisitPlan.kind === 'skip') return { kind: 'changed' }
      if (revisitPlan.kind === 'fault') {
        return {
          kind: 'faulted',
          decision: fault(
            'GUARD_RECHECK_FAILED',
            'the re-check could not plan the invocation anymore; invocation refused.',
          ),
        }
      }
      const stage = await analyzePlan(execution, revisitPlan, {
        signal: revisitSignal,
        policy: revisitPolicy,
        domainPacks: revisitDomainPacks,
      })
      return {
        kind: 'verdict',
        analysis: stage.analysis,
        evidence: stage.evidence,
        verdict: normalizeVerdict(decide(stage.evidence, revisitPolicy)),
        policy: revisitPolicy,
      }
    }

    const outcome = await runAuthorization(execution, decideFirst, recheck)
    if (outcome.kind === 'allow') return { kind: 'allow', record: outcome.record ?? undefined }
    return { kind: 'deny', decision: outcome.decision }
  }

  ctx.effect(() =>
    ctx.on('tools/pre-execute', async (execution: Execution, next: () => Promise<unknown>): Promise<unknown> => {
      // 自保护：会削弱、禁用、移除或替换 dsh-guardrails 自身的 plugin_manager 调用，
      // 经人类通道确认一次（无通道时失败关闭）。此分支独立于分析流水线与所有配置开关；
      // 其他所有调用保留下方既有行为不变。
      if (execution && execution.name === 'plugin_manager') {
        const weaken = classifyPluginManagerCall(execution.arguments)
        if (weaken) {
          const outcome = await handleSelfProtect(execution, weaken)
          if (outcome.kind === 'deny') return { kind: 'deny', reason: outcome.reason }
          // 批准后仍可能被取消/卸载：与普通路径一致，只在未中止时登记并放行。
          if (lifetime.signal.aborted) {
            const denial = renderFaultIfNeeded(fault('ANALYSIS_DISPOSED', 'guardrails was unloaded during approval.'))!
            completed.set(execution, { kind: 'deny', reason: denial.reason })
            return { kind: 'deny', reason: denial.reason }
          }
          if (execution.signal?.aborted) {
            const denial = renderFaultIfNeeded(fault('ANALYSIS_CANCELLED', 'invocation cancelled before dispatch.'))!
            completed.set(execution, { kind: 'deny', reason: denial.reason })
            return { kind: 'deny', reason: denial.reason }
          }
          // 登记本次调用的一次性授权，并把批准时捕获的真实语义身份（随 outcome 穿回，绝不在此
          // 重新从 execution.arguments 取值）作为绑定，交由最终守卫原子消费；
          // 通知凭据随 completed 携带，只有最终守卫成功消费时才转给后执行通知。
          completed.set(execution, { kind: 'allow', binding: outcome.identity, notice: outcome.record })
          return next()
        }
      }
      let required: boolean
      try {
        required = requiresAnalysis(ctx, execution)
      } catch {
        required = true
      }
      if (!required) return next()
      let decision: { kind: string; decision?: Verdict; record?: ConfirmedGrant }
      try {
        const plan = await planExecution(ctx, execution, { parsePatch })
        decision =
          plan.kind === 'skip'
            ? { kind: 'allow' }
            : plan.kind === 'fault'
              ? { kind: 'deny', decision: fault(plan.code, plainFaultDetail(plan.code, plan.reason)) }
              : await analyzeRequired(execution, plan)
      } catch {
        // 解析器/证据诊断可能内嵌源码文本；只报告类别。
        decision = {
          kind: 'deny',
          decision: fault(
            'ANALYSIS_UNAVAILABLE',
            'official syntax or target analysis failed; invocation refused. Check parser availability and valid syntax.',
          ),
        }
      }
      if (decision.kind !== 'allow') {
        const denial = renderFaultIfNeeded(
          decision.decision ?? fault('ANALYSIS_UNAVAILABLE', 'analysis failed; invocation refused.'),
        )!
        completed.set(execution, { kind: 'deny', reason: denial.reason })
        return { kind: 'deny', reason: denial.reason }
      }
      if (lifetime.signal.aborted) {
        const denial = renderFaultIfNeeded(fault('ANALYSIS_DISPOSED', 'guardrails was unloaded during analysis.'))!
        completed.set(execution, { kind: 'deny', reason: denial.reason })
        return { kind: 'deny', reason: denial.reason }
      }
      if (execution.signal?.aborted) {
        const denial = renderFaultIfNeeded(fault('ANALYSIS_CANCELLED', 'invocation cancelled before dispatch.'))!
        completed.set(execution, { kind: 'deny', reason: denial.reason })
        return { kind: 'deny', reason: denial.reason }
      }
      // 全部检查通过：登记一次性 allow，并把确认通知凭据随 completed 携带，
      // 只有最终守卫成功消费该 allow 时才生成后执行通知。
      completed.set(execution, { kind: 'allow', notice: decision.record })
      return next()
    }),
  )

  /**
   * 后执行结构化通知：一次受门禁保护调用的人工确认会作为附加用户消息呈现给模型。
   * 只有确实携带已记录确认的执行且结果为接受时才得到通知；普通放行绝不获得。读取会移除记录，
   * 使同一执行无法重复注入该通知。
   */
  ctx.effect(() =>
    ctx.on(
      'tools/post-execute',
      async (execution: Execution, result: unknown, next: () => Promise<unknown>): Promise<unknown> => {
        const downstream = await next()
        const record = confirmationRecords.get(execution)
        if (!record) return downstream
        confirmationRecords.delete(execution)
        // 只有真实且被接受的分发才得到通知：下游 block 或错误结果（例如后续策略拒绝）
        // 不得声称 "allowed ONCE"。
        const typedDownstream = downstream as { kind?: unknown; additionalContexts?: unknown } | null | undefined
        if (
          !typedDownstream ||
          typedDownstream.kind !== 'accept' ||
          (result as { isError?: unknown } | null | undefined)?.isError === true
        )
          return downstream
        const notice = confirmationNotice(record)
        const contexts = Array.isArray(typedDownstream.additionalContexts) ? typedDownstream.additionalContexts : []
        return { ...typedDownstream, additionalContexts: [notice, ...contexts] }
      },
    ),
  )

  ctx.effect(() =>
    ctx.tools.guard((execution: Execution): unknown => {
      // 自保护：最终守卫独立于预执行分支自行重新归类并原子消费一次性授权，使前置分支无法短路。
      if (execution && execution.name === 'plugin_manager') {
        const liveIdentity = selfProtectIdentity(execution.arguments)
        const prior = completed.get(execution)
        if (liveIdentity !== null) {
          // 削弱调用：必须有绑定当前语义身份的一次性授权，成功消费后才放行并转交通知。
          if (lifetime.signal.aborted) {
            return {
              reason: renderFaultIfNeeded(fault('ANALYSIS_DISPOSED', 'guardrails was unloaded during approval.'))!
                .reason,
            }
          }
          if (execution.signal?.aborted) {
            return { reason: renderFaultIfNeeded(fault('ANALYSIS_CANCELLED', 'invocation cancelled.'))!.reason }
          }
          completed.delete(execution)
          if (!prior || prior.kind !== 'allow' || prior.binding !== liveIdentity) {
            return {
              reason: renderFaultIfNeeded(
                fault(
                  'SELFPROTECT_UNAUTHORIZED',
                  'the self-protection call has no matching one-time authorization for this exact invocation; dispatch refused.',
                ),
              )!.reason,
            }
          }
          if (prior.notice) confirmationRecords.set(execution, prior.notice)
          return undefined
        }
        // 非削弱调用：若此前绑定过一次自保护授权（说明批准的是削弱调用，随后被改写为非削弱），
        // 必须消费掉旧授权防止复用，并按语义变化拒绝。
        if (prior && prior.binding !== undefined) {
          completed.delete(execution)
          return {
            reason: renderFaultIfNeeded(
              fault(
                'GUARD_SCOPE_CHANGED',
                'the confirmed self-protection call changed to a non-weakening operation after approval; invocation refused.',
              ),
            )!.reason,
          }
        }
      }
      let required: boolean
      try {
        required = requiresAnalysis(ctx, execution)
      } catch {
        return {
          reason: renderFaultIfNeeded(
            fault('ANALYSIS_UNAVAILABLE', 'front-door classification failed at the final guard; invocation refused.'),
          )!.reason,
        }
      }
      // 设计性跳过不携带可分析能力，原样通过；必需执行若没有已完成分析即为有界故障
      // （对必需分析的提前跳过绝不能授予分发）。
      if (!required) return undefined
      if (lifetime.signal.aborted) {
        return {
          reason: renderFaultIfNeeded(fault('ANALYSIS_DISPOSED', 'guardrails was unloaded during analysis.'))!.reason,
        }
      }
      if (execution.signal?.aborted) {
        return { reason: renderFaultIfNeeded(fault('ANALYSIS_CANCELLED', 'invocation cancelled.'))!.reason }
      }
      // 已完成决策恰好被消费一次：读取会移除条目，使同一执行在第二次分发尝试时无法复用早先的
      // 裁决（第二次尝试会命中下方的有界故障）。
      const result = completed.get(execution)
      completed.delete(execution)
      if (!result) {
        return {
          reason: renderFaultIfNeeded(
            fault(
              'ANALYSIS_MISSING',
              'guardrails has no completed analysis for this exact invocation; dispatch refused.',
            ),
          )!.reason,
        }
      }
      if (result.kind === 'allow') {
        // 成功消费一次性 allow：只有此刻才把确认通知凭据登记给后执行通知。
        if (result.notice) confirmationRecords.set(execution, result.notice)
        return undefined
      }
      return {
        reason: result.reason ?? renderFaultIfNeeded(fault('APPROVAL_CANCELLED', 'no one-time authorization.'))!.reason,
      }
    }),
  )

  return { completed, lifetime }
}

/** 去除合成故障的 code 前缀，使稳定文本保持单一来源。 */
function plainFaultDetail(code: string, reason: unknown): unknown {
  const prefix = `${code}: `
  return typeof reason === 'string' && reason.startsWith(prefix) ? reason.slice(prefix.length) : reason
}

/** 一条裁决的已确认规则 id，主规则在前，已去重。 */
function ruleIdsOf(verdict: Verdict | null | undefined): string[] {
  const ids = Array.isArray(verdict?.ruleIds) ? verdict!.ruleIds!.map(String) : []
  if (ids.length === 0 && typeof verdict?.ruleId === 'string' && verdict.ruleId) ids.push(verdict.ruleId)
  return [...new Set(ids)]
}

/** 审批卡片的本地化 `displayReason`。消费确认的结构化 Scope；当确认信息缺失或摘要为空时
 * 返回 undefined（且绝不抛出），使调用方省略该字段，而原始 `reason`（审计固定区块）保持权威。 */
export function displayReasonOf(confirmInfo: unknown): { en: string; zh: string } | undefined {
  if (!confirmInfo || typeof confirmInfo !== 'object' || Array.isArray(confirmInfo)) return undefined
  const typed = confirmInfo as { ruleIds?: unknown; scope?: unknown }
  if (!Array.isArray(typed.ruleIds)) return undefined
  const scope = typed.scope
  if (scope !== undefined && (scope === null || typeof scope !== 'object' || Array.isArray(scope))) return undefined
  try {
    const summary = confirmSummary(scope, typed.ruleIds)
    if (
      !summary ||
      typeof summary.en !== 'string' ||
      summary.en === '' ||
      typeof summary.zh !== 'string' ||
      summary.zh === ''
    )
      return undefined
    return { en: summary.en, zh: summary.zh }
  } catch {
    return undefined
  }
}

const NOTICE_SCOPE_MAX = 240

/** `approval`/`question` → 显示提示的卡片；其他一律原样。 */
function noticeChannelLabel(channel: unknown): string {
  if (channel === 'approval') return 'approval-card'
  if (channel === 'question') return 'question-card'
  return typeof channel === 'string' && channel !== '' ? channel : 'unknown'
}

/** 通知用的人类单段 scope；当记录的结构化 scope 为空或未捕获时省略。由确认所授权的 Scope
 * 对象渲染——绝不从显示文本反解析。 */
function noticeScopeText(record: ConfirmedGrant | null | undefined, ruleIds: string[]): string {
  const scope = record?.scope
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).length === 0) return ''
  let summary = ''
  try {
    summary = confirmSummary(scope, ruleIds).en
  } catch {
    summary = ''
  }
  const text = typeof summary === 'string' ? summary.replace(/\s+/g, ' ').trim() : ''
  if (text === '' || text === 'not captured') return ''
  return text.length > NOTICE_SCOPE_MAX ? `${text.slice(0, NOTICE_SCOPE_MAX)}…` : text
}

/** 把确认通知带给模型的结构化用户消息。 */
function confirmationNotice(record: ConfirmedGrant | null | undefined): Record<string, unknown> {
  const ruleIds = Array.isArray(record?.ruleIds) ? record!.ruleIds : []
  const lines = [
    '[Guardrails] Approved once for this call; this approval is not reusable.',
    `rule=${ruleIds.join(',')}`,
    'confirmed_by=answerer',
    `channel=${noticeChannelLabel(record?.channel)}`,
  ]
  const scope = noticeScopeText(record, ruleIds)
  if (scope) lines.push(`scope=${scope}`)
  lines.push('this_call_only=yes')
  const text = lines.join('\n')
  const summary = ruleIds.length > 0 ? `Guardrails confirmation (${ruleIds.join(',')})` : 'Guardrails confirmation'
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'dsh-guardrails', form: 'notice', summary },
  }
}
