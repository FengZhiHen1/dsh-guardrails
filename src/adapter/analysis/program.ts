// program — 对内存中程序源做尽力静态分析（执行面）。
//
// 入口 `createProgramAnalyzer(options)` 实现共享 provider 契约：
// `analyze(unit, env)` 通过 env 回调上报事实且无返回值；`dispose()` 释放缓存的
// 运行时探测资源。
//
// 设计依据：docs/decisions/DSR-026-执行面尽力分析.md 与
// docs/technical-details/跨语言删除分析.md。分析只读取源（AST 遍历加纯字面量
// 路径运算）；它从不执行、导入、编译或求值受检单元，也从不直接触碰文件系统。
// 事实被委托而非判定：流水线中唯一的决策点拥有处置权。
//
// env 契约（由流水线固定）：
// - env.signal (AbortSignal)、env.limits { timeoutMs, maxInputBytes, maxOutputBytes, maxSteps }
// - env.command(executable, args, { origin, context, condition })
//     对 NON-runtime 可执行文件的静态 argv 进程派生（命令事实）
// - env.operation(action, target, { origin, context, condition, recursive, preview, details })
//     action 'delete' | 'move-source'；target 为 AbstractPath（exact/subtree/pattern/unknown）
// - env.child(input)
//     { source: { kind: 'argv', executable, args }, language: 'unknown', context, origin }
//       -> 语言运行时派生；由入口识别器负责
//     { source: { kind: 'inline', text }, language: <dialect>, context, origin }
//       -> 内嵌 shell 文本（os.system / child_process.exec …）
// - env.gap(kind, origin)、env.candidate(kind, reason, knownScope?, origin?)、env.step(count)
//
// 步数记账：env.limits.maxSteps 是整棵分析树（含子单元）剩余的共享 walker 预算。
// provider 把自己的 AST 遍历限制在该预算内并返回 `stepsUsed`；program.js 在 provider
// 返回后通过 env.step(stepsUsed) 恰好扣减一次——按事实步进会重复计费共享工作。
//
// 失败语义（按 lead 契约区分）：
// - 可执行文件缺失（无探测到的 Python 运行时 / 未安装 typescript）
//     -> gap 'no-python-runtime' / 'no-typescript-runtime'，不抛异常
// - 解析子进程失败、超时、协议损坏 -> 抛出（流水线把分析器故障走解析失败分支，
//     绝不当作已检查）
// - 预算耗尽 -> 已发出部分事实，外加 gap 'budget-exhausted'
// - 源码语法错误（Python）-> gap 事实 'parse-failed'；JS/TS 解析
//     诊断 -> gap 'parse-diagnostics' 并带部分事实
// - provider 内部错误 -> 作为 ProgramAnalysisError 抛出

import { createPythonProvider, RuntimeAbsent, RuntimeFailed } from './program/python.js'
import { createJsProvider } from './program/js.js'
import {
  DEFAULT_LIMITS,
  normalizeTarget,
  factOrigin,
  shellLanguageForPlatform,
  type ProviderOutcome,
  type ProgramLimits,
} from './program/common.js'

/** Provider 环境（结构边界；由流水线提供这些回调）。 */
export interface ProgramEnv {
  signal?: AbortSignal
  limits?: Partial<ProgramLimits>
  command(executable: unknown, args: unknown, options: Record<string, unknown>): void
  operation(action: unknown, target: unknown, options: Record<string, unknown>): void
  child(input: Record<string, unknown>): void
  gap(kind: string, origin?: unknown): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown, origin?: unknown): void
  step?(count?: number): void
}

/** 一个内联程序单元（在 analyze 入口处校验）。 */
export interface ProgramUnit {
  unitId: string
  source: { kind: string; text: string }
  language: string
  context?: Record<string, unknown>
  origin?: unknown
}

export class ProgramAnalysisError extends Error {
  code: string
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProgramAnalysisError'
    this.code = code
  }
}

const PROGRAM_LANGUAGES = new Set(['python', 'javascript', 'typescript'])
// Shell 方言属于 shell provider；若某个到达 program 分析器，则上报而非
// 臆断为某种程序语言。
const SHELL_LANGUAGES = new Set(['bash', 'posix', 'powershell'])

function validateUnit(unit: unknown): void {
  if (!unit || typeof unit !== 'object') throw new TypeError('unit must be an object')
  const u = unit as Record<string, unknown>
  if (typeof u.unitId !== 'string' || u.unitId.length === 0)
    throw new TypeError('unit.unitId must be a non-empty string')
  const source = u.source as Record<string, unknown> | null | undefined
  if (!source || source.kind !== 'inline' || typeof source.text !== 'string') {
    throw new TypeError('unit.source must be { kind: "inline", text: string }')
  }
  if (typeof u.language !== 'string') throw new TypeError('unit.language must be a string')
}

function emitFacts(unit: ProgramUnit, env: ProgramEnv, facts: unknown[]): void {
  for (const rawFact of facts) {
    if (env.signal?.aborted) return
    const fact = rawFact as Record<string, unknown>
    const origin = factOrigin(unit.origin, fact)
    switch (fact.t) {
      case 'operation':
        env.operation(fact.action, normalizeTarget(fact.target), {
          origin,
          context: unit.context,
          condition: fact.condition,
          recursive: fact.recursive === 'unknown' ? 'unknown' : fact.recursive === true,
          preview: false,
          details: fact.details,
        })
        break
      case 'command':
        env.command(fact.executable, fact.args ?? [], { origin, context: unit.context, condition: fact.condition })
        break
      case 'shell':
        env.child({
          source: { kind: 'inline', text: fact.text },
          language: shellLanguageForPlatform(unit.context?.platform),
          context: unit.context,
          origin,
          condition: fact.condition,
        })
        break
      case 'child-script':
        env.child({
          source: { kind: 'argv', executable: fact.executable, args: fact.args ?? [] },
          language: 'unknown',
          context: unit.context,
          origin,
          condition: fact.condition,
        })
        break
      case 'candidate':
        env.candidate(fact.kind, fact.reason, fact.knownScope, origin)
        break
      case 'gap': {
        // 当单元 origin 是对象形状时，env.gap(kind, origin) 把 detail/line/function
        // 放在 origin 对象内部携带。
        let gapOrigin: unknown = origin
        if (
          origin &&
          typeof origin === 'object' &&
          !Array.isArray(origin) &&
          (fact.detail || fact.line !== undefined || fact.function !== undefined)
        ) {
          const obj: Record<string, unknown> = { ...(origin as Record<string, unknown>) }
          if (fact.detail !== undefined) obj.detail = fact.detail
          if (fact.line !== undefined) obj.line = fact.line
          if (fact.function !== undefined) obj.function = fact.function
          gapOrigin = obj
        }
        env.gap(fact.kind as string, gapOrigin)
        break
      }
      default:
        break
    }
  }
}

export function createProgramAnalyzer(options: { pythonExecutable?: unknown; typescript?: unknown } = {}) {
  const python = createPythonProvider({ pythonExecutable: options.pythonExecutable })
  const js = createJsProvider({ typescript: options.typescript })
  let disposed = false

  return {
    /**
     * 分析一个内联程序单元。通过 env 上报事实；无返回值。
     * @throws {TypeError} 单元畸形时（调用方违反契约）
     * @throws {ProgramAnalysisError} provider 解析故障时（超时/协议）
     */
    async analyze(unit: unknown, env: ProgramEnv) {
      if (disposed) throw new ProgramAnalysisError('DISPOSED', 'program analyzer disposed')
      validateUnit(unit)
      const u = unit as ProgramUnit
      if (!env || typeof env !== 'object') throw new TypeError('env must be an object')
      if (env.signal?.aborted) return
      const limits = { ...DEFAULT_LIMITS, ...(env.limits ?? {}) } as ProgramLimits
      for (const key of ['timeoutMs', 'maxInputBytes', 'maxOutputBytes', 'maxSteps'] as const) {
        const value = limits[key]
        if (!Number.isSafeInteger(value) || value < 1)
          throw new TypeError(`env.limits.${key} must be a positive integer`)
      }
      if (limits.deadline !== undefined && (!Number.isSafeInteger(limits.deadline) || limits.deadline <= 0)) {
        throw new TypeError('env.limits.deadline must be a positive epoch timestamp')
      }
      const text = u.source.text
      const context = u.context ?? {}
      const origin = factOrigin(u.origin, null)

      if (Buffer.byteLength(text, 'utf8') > limits.maxInputBytes) {
        env.gap('input-limit', origin)
        return
      }
      if (!PROGRAM_LANGUAGES.has(u.language)) {
        env.gap(SHELL_LANGUAGES.has(u.language) ? 'no-program-provider' : 'no-provider', origin)
        return
      }

      let outcome: ProviderOutcome
      if (u.language === 'python') {
        try {
          outcome = await python.analyze(text, {
            cwd: context.cwd,
            platform: context.platform,
            limits,
            signal: env.signal,
          })
        } catch (error) {
          if (error instanceof RuntimeAbsent) {
            env.gap('no-python-runtime', origin)
            return
          }
          if (error instanceof RuntimeFailed)
            throw new ProgramAnalysisError('PYTHON_PARSER', error.message, { cause: error })
          throw error
        }
      } else {
        let jsOutcome: ProviderOutcome
        try {
          jsOutcome = js.analyze(text, {
            language: u.language,
            cwd: context.cwd,
            platform: context.platform,
            limits,
            signal: env.signal,
          })
        } catch (error) {
          if (error && (error as { unavailable?: unknown }).unavailable) {
            env.gap('no-typescript-runtime', origin)
            return
          }
          if (error === 'cancelled') return
          if (error === 'timeout') throw new ProgramAnalysisError('JS_TIMEOUT', 'js walker deadline exceeded')
          throw new ProgramAnalysisError(
            'JS_PARSER',
            String((error as { message?: unknown } | null | undefined)?.message ?? error),
            { cause: error },
          )
        }
        if (jsOutcome.parseDiagnostics) env.gap('parse-diagnostics', origin)
        outcome = jsOutcome
      }

      emitFacts(u, env, outcome.facts)
      if (outcome.truncated) env.gap('budget-exhausted', origin)
      if (outcome.stepsUsed > 0) env.step?.(outcome.stepsUsed)
    },

    /** 释放缓存的运行时探测资源；调用一次是安全的。 */
    dispose() {
      if (disposed) return
      disposed = true
      python.dispose()
      js.dispose()
    },
  }
}
