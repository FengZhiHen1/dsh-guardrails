import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import path from 'node:path'
import { resolveCommand } from './commands.js'
import { analyzeCmdInline } from './cmd.js'
import { createShellAnalyzer } from './shell.js'
import { createProgramAnalyzer } from './program.js'
import { inlineCredentialDecision } from '../../core/redaction.js'
import { textMentionsCredential } from '../../core/rules.js'
import type {
  CoverageGap,
  CoverageStatus,
  EmittedOperationFact,
  EmittedRiskFinding,
  ExecutionCondition,
} from '../../core/facts.js'
import type { ExecutionContext } from '../context.js'

/** 单个分析器实例的有界资源包络。 */
interface Limits {
  [key: string]: number
  timeoutMs: number
  /** 单次分析允许在预算之外等待持久 helper 冷启动的累计上限（冷启动预算）。 */
  startupTimeoutMs: number
  maxSourceBytes: number
  maxInputBytes: number
  maxTotalBytes: number
  maxOutputBytes: number
  maxDepth: number
  maxUnits: number
  maxFiles: number
  maxSteps: number
  maxOperations: number
  maxConcurrent: number
  maxQueue: number
}

/** 每个单元与事实都携带的执行上下文（结构；所有字段可选）；唯一权威定义见 `../context.js`。 */
type UnitContext = ExecutionContext

/** 一个分析来源（argv、内联文本、脚本文件或包脚本）。 */
interface InnerSource {
  [key: string]: unknown
  kind: string
  executable?: unknown
  args?: unknown[]
  text?: unknown
  path?: unknown
  script?: unknown
}

/** 一个提交分析的单元：来源加路由上下文。 */
interface UnitInput {
  [key: string]: unknown
  source: InnerSource
  language?: string
  context?: UnitContext
  condition?: string
  origin?: unknown
  ancestors?: string[]
}

/** 一个入队等待分析的单元（已解析的 UnitInput 加流水线记账）。 */
interface Frame {
  [key: string]: unknown
  unitId: string
  depth: number
  language: string
  context: UnitContext
  condition: string
  order: number[]
  origin: Record<string, unknown>
  ancestors: string[]
  source: InnerSource
}

/** 一条已发出的操作事实——公共契约 `EmittedOperationFact`（`target` 为规范化前的
 * 动态值）。唯一权威定义见 `src/core/facts.ts`。 */
type Operation = EmittedOperationFact

/** 一条已发出的风险发现（`kind`/`reason`/`knownScope` 为动态值）——公共契约
 * `EmittedRiskFinding`，唯一权威定义见 `src/core/facts.ts`。 */
type Candidate = EmittedRiskFinding

/** 一条覆盖缺口——公共契约 `CoverageGap`。 */
type Gap = CoverageGap

interface AnalysisResult {
  status: CoverageStatus
  operations: Operation[]
  candidates: Candidate[]
  gaps: Gap[]
  inlineCredential?: boolean
  credentialTextMention?: boolean
}

/** env.operation/env.command 接受的选项。 */
interface FactOptions {
  [key: string]: unknown
  context?: UnitContext
  origin?: Record<string, unknown>
  condition?: string
  recursive?: boolean | 'unknown'
  preview?: boolean
  details?: unknown
}

/** 交给 provider 的单单元环境（结构边界）。 */
interface AnalyzerEnv {
  [key: string]: unknown
  signal: AbortSignal
  /** 本次调用生效的可选领域识别包 id；命令目录据此决定原生增量分析是否参与。 */
  domainPacks: readonly string[]
  gap(kind: string, origin?: unknown): void
  operation(action: string, target: unknown, options?: FactOptions): void
  candidate(kind: unknown, reason: unknown, knownScope?: unknown, origin?: unknown): void
  child(input: unknown): void
  readonly limits: Record<string, number>
  step(n?: number): void
  command(executable: unknown, args: unknown[], options?: FactOptions): void
}

/** 注入的解析器/provider 契约（analyze 加可选的 dispose／预热）。 */
interface AnalyzerProvider {
  analyze(unit: unknown, env: unknown): unknown
  dispose?(): unknown
  /** 可选：预热持久解析器 helper（一次性冷启动）。 */
  warmup?(): Promise<void> | void
  /** 可选：等待持久解析器 helper 就绪。 */
  ready?(): Promise<void>
}

interface ExecutionAnalyzerOptions {
  limits?: Partial<Limits>
  shell?: AnalyzerProvider
  program?: AnalyzerProvider
}

/** 单次 analyze 调用的选项；`domainPacks` 是调用级有效配置中的可选领域包集合。 */
export interface AnalyzeCallOptions {
  signal?: AbortSignal
  domainPacks?: readonly string[]
}

// 临时上限在发布测量尚未就绪期间让分析保持有界。
const DEFAULT_LIMITS: Limits = Object.freeze({
  timeoutMs: 8_000,
  // 单次分析内累计的冷启动等待上限，与解析器 startupTimeoutMs 取同值（10s）：一次
  // 分析最多在预算之外再等一次慢冷启动。由此「一次分析总时间 ≤ timeoutMs + 10s」，
  // 冷启动再慢或 helper 反复退出也不会让分析无限延长。
  startupTimeoutMs: 10_000,
  maxSourceBytes: 512 * 1024,
  maxInputBytes: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxOutputBytes: 8 * 1024 * 1024,
  maxDepth: 10,
  maxUnits: 32,
  maxFiles: 16,
  maxSteps: 150_000,
  maxOperations: 2_000,
  maxConcurrent: 3,
  maxQueue: 12,
})

class LocalBudgetError extends Error {}

function combineCondition(left: string | undefined, right: string | undefined): ExecutionCondition {
  if (left === 'unknown' || right === 'unknown') return 'unknown'
  if (left === 'possible' || right === 'possible') return 'possible'
  return 'certain'
}

function compareOrder(left: number[], right: number[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return left.length - right.length
}

const hostPaths = (platform: string | undefined) => (platform === 'win32' ? path.win32 : path.posix)

/** 目标可能是未解析动态操作数的内容动作（R-04 扫描门禁）。 */
const TEXT_SCAN_ACTIONS = new Set([
  'read-content',
  'copy-content',
  'write-content',
  'truncate-content',
  'delete',
  'move-source',
])

/** 解释器脚本文件正文被有意置于分析面之外（RR-5）：
 * 只读取内联 `-c`/`-e`/PTC 与 Shell 脚本文件。 */
const PROGRAM_FILE_LANGUAGES = new Set(['python', 'javascript', 'typescript'])

/** 本次分析是否有任何内容操作携带未解析的动态操作数。
 * 纯元数据观测永不符合。 */
function hasUnresolvedProtectedOperand(operations: Operation[]): boolean {
  return operations.some(
    (operation) =>
      TEXT_SCAN_ACTIONS.has(operation.action) &&
      (operation.target as { kind?: unknown } | null | undefined)?.kind === 'unknown',
  )
}

function decodeSource(bytes: Uint8Array): string | undefined {
  const utf16 =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  try {
    const text = new TextDecoder(utf16, { fatal: true }).decode(bytes)
    return text.includes('\0') ? undefined : text
  } catch {
    return undefined
  }
}

/** 一次有界来源读取的结果：`gap` 或 (`text`,`size`) 二者恰有一个被设置。 */
interface ReadSourceResult {
  gap?: string
  text?: string
  size?: number
}

async function readSource(filename: string, byteLimit: number, signal: AbortSignal): Promise<ReadSourceResult> {
  const before = await lstat(filename, { bigint: true })
  if (!before.isFile()) return { gap: 'non-regular-source' }
  if (before.size > BigInt(byteLimit)) return { gap: 'source-size' }
  const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const actual = await handle.stat({ bigint: true })
    if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev) return { gap: 'source-changed' }
    const bytes = Buffer.alloc(byteLimit + 1)
    let size = 0
    while (size < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > byteLimit) return { gap: 'source-size' }
    const after = await handle.stat({ bigint: true })
    if (after.size !== actual.size || after.mtimeNs !== actual.mtimeNs || BigInt(size) !== actual.size)
      return { gap: 'source-changed' }
    const text = decodeSource(bytes.subarray(0, size))
    return text === undefined ? { gap: 'encoding-unknown' } : { text, size }
  } finally {
    await handle.close()
  }
}

function makePool(capacity: number, queueLimit: number): (signal: AbortSignal) => Promise<(() => void) | undefined> {
  let active = 0
  const queue = new Set<() => void>()
  const release = (): void => {
    const next = queue.values().next().value
    if (next) {
      queue.delete(next)
      next()
    } else active--
  }
  return async (signal) => {
    signal.throwIfAborted()
    if (active < capacity) {
      active++
      return release
    }
    if (queue.size >= queueLimit) return undefined
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        queue.delete(onReady)
        reject(signal.reason)
      }
      const onReady = () => {
        signal.removeEventListener('abort', onAbort)
        resolve(release)
      }
      queue.add(onReady)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

/** 通过共享预算分析来源。解析器适配器上报事实与子单元。 */
export function createExecutionAnalyzer({ limits: overrides = {}, shell, program }: ExecutionAnalyzerOptions = {}) {
  const limits = { ...DEFAULT_LIMITS, ...overrides } as Limits
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0) throw new RangeError(`Invalid analysis limit: ${key}`)
  }
  const lifetime = new AbortController()
  const enter = makePool(limits.maxConcurrent, limits.maxQueue)
  const shellAnalyzer = shell ?? createShellAnalyzer({ limits })
  const programAnalyzer = program ?? createProgramAnalyzer()
  // 可选的 helper 就绪等待：注入的 provider 未必提供，缺失时退化为原行为。
  const shellReady = typeof shellAnalyzer.ready === 'function' ? () => shellAnalyzer.ready!() : null
  const providers = new Map<string, AnalyzerProvider>([
    ['bash', shellAnalyzer],
    ['posix', shellAnalyzer],
    ['powershell', shellAnalyzer],
    // DSR-031 决定 2：`cmd` 方言的子单元（如 `ssh host cmd /c …`）复用受限的
    // cmd 词法器。它只依赖 `unit.source.text` 和 `unit.context`。
    [
      'cmd',
      {
        analyze: (unit, env) =>
          analyzeCmdInline(
            unit as Parameters<typeof analyzeCmdInline>[0],
            env as Parameters<typeof analyzeCmdInline>[1],
          ),
      },
    ],
    ['python', programAnalyzer],
    ['javascript', programAnalyzer],
    ['typescript', programAnalyzer],
  ])

  async function analyze(input: UnitInput, { signal: callerSignal, domainPacks }: AnalyzeCallOptions = {}) {
    const enabledPacks: readonly string[] = Array.isArray(domainPacks)
      ? domainPacks.filter((id): id is string => typeof id === 'string')
      : []
    // 分析预算用一个可暂停的控制器表达：持久 helper 的冷启动不计入 8s 分析截止，
    // 其余工作仍受同一紧预算约束。真正挂死时由解析器 startupTimeout 拒绝并按 fault 收口。
    const budget = new AbortController()
    let deadline = performance.now() + limits.timeoutMs
    let deadlineMs = Date.now() + limits.timeoutMs
    const signal = AbortSignal.any([lifetime.signal, budget.signal, ...(callerSignal ? [callerSignal] : [])])
    const expire = () => budget.abort(new Error('Analysis deadline exceeded'))
    let budgetTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(expire, limits.timeoutMs)
    const result: AnalysisResult = { status: 'complete', operations: [], candidates: [], gaps: [] }
    const frames: Frame[] = []
    const order = new WeakMap<Operation, number[]>()
    // 本次调用实际分析的各单元源文本（已是预算预留过的引用，不额外保留）：
    // 凭据文本扫描只读取这些。
    const scannedTexts: string[] = []
    let sequence = 0
    let expired = false
    let count = 0
    let files = 0
    let bytes = 0
    let steps = 0
    let release: (() => void) | undefined
    let unit: Frame | undefined

    // 本次分析已累计在预算之外花费的冷启动等待；受 startupTimeoutMs 封顶，
    // 保证一次分析的总时长为 timeoutMs + startupTimeoutMs（有界）。
    let startupSpent = 0

    /** 暂停预算计时；返回的恢复函数把（受冷启动预算封顶的）等待时长补回截止。 */
    function pauseBudget(): () => void {
      if (budgetTimer) {
        clearTimeout(budgetTimer)
        budgetTimer = undefined
      }
      const started = performance.now()
      return () => {
        const waited = performance.now() - started
        const remaining = Math.max(0, limits.startupTimeoutMs - startupSpent)
        const credited = Math.min(waited, remaining)
        startupSpent += credited
        if (credited > 0) {
          deadline += credited
          deadlineMs += credited
        }
        if (!budget.signal.aborted) budgetTimer = setTimeout(expire, Math.max(0, deadline - performance.now()))
      }
    }

    // 冷启动不计入分析预算：仅当单元实际需要尚未就绪的持久 PowerShell helper 时，在预算
    // 之外等待其就绪。等待受两重约束：单次及累计冷启动预算（startupTimeoutMs，超出后不再
    // 暂停，冷启动转入紧预算并按 deadline 收口），以及调用方/生命周期的取消。取消必须及时
    // 生效——不能让一个分析卡在冷启动等待里无视取消、长期占用队列槽与预算。
    let startupFailed = false
    async function awaitShellReady(language: string | undefined): Promise<void> {
      if (!shellReady || (language !== 'powershell' && language !== 'pwsh')) return
      if (signal.aborted) return
      // 累计冷启动预算已耗尽：不再暂停，交由常规 deadline/取消收口。
      if (startupSpent >= limits.startupTimeoutMs) return
      const resume = pauseBudget()
      let onAbort = () => {}
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('Analysis aborted during startup'))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        await Promise.race([shellReady(), aborted])
      } catch (error) {
        // 取消/生命周期中止不是冷启动失败：不标记 startupFailed，也不吞掉取消。
        if (signal.aborted) throw error
        startupFailed = true
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
        resume()
      }
    }

    function gap(kind: string, origin: unknown = unit?.origin): void {
      if (result.status === 'complete') result.status = 'partial'
      if (result.gaps.length < limits.maxOperations) {
        result.gaps.push({ kind, unitId: unit?.unitId, origin })
      }
    }

    function checkDeadline(): void {
      signal.throwIfAborted()
      if (performance.now() >= deadline) {
        expired = true
        throw new Error('Analysis deadline exceeded')
      }
    }

    function enqueue(input: UnitInput, depth: number, parent: Frame | undefined = unit): void {
      if (depth > limits.maxDepth || count >= limits.maxUnits) {
        gap('unit-budget', input.origin)
        return
      }
      const index = ++count
      const origin = (input.origin ?? parent?.origin ?? { entry: 'program' }) as Record<string, unknown>
      frames.push({
        ...input,
        unitId: String(index),
        depth,
        language: input.language ?? 'unknown',
        context: input.context ?? parent?.context ?? { domain: 'unknown' },
        condition: combineCondition(parent?.condition, input.condition),
        order: [...(parent?.order ?? []), sequence++],
        origin: { ...origin, ...(parent && { parentUnitId: parent.unitId }) },
        ancestors: input.ancestors ?? parent?.ancestors ?? [],
      })
    }

    function reserve(size: number): void {
      if (size > limits.maxSourceBytes || bytes + size > limits.maxTotalBytes) throw new LocalBudgetError('source-size')
      bytes += size
    }

    try {
      release = await enter(signal)
      if (!release) {
        result.status = 'fault'
        gap('queue-full', input.origin)
        return result
      }
      enqueue(input, 0)
      while (frames.length) {
        checkDeadline()
        unit = frames.shift()
        if (!unit) break
        const scope = (origin: Record<string, unknown>): Record<string, unknown> => ({ ...unit!.origin, ...origin })
        const operation = (action: string, target: unknown, options: FactOptions = {}): void => {
          if (result.operations.length >= limits.maxOperations) throw new LocalBudgetError('operation-budget')
          const fact: Operation = {
            action,
            target,
            context: options.context ?? unit!.context,
            origin: scope(options.origin ?? {}),
            condition: combineCondition(unit!.condition, options.condition),
            recursive: options.recursive ?? false,
            preview: options.preview === true,
            ...(options.details ? { details: options.details } : {}),
          }
          order.set(fact, [...unit!.order, sequence++])
          result.operations.push(fact)
        }
        const candidate = (kind: unknown, reason: unknown, knownScope: unknown, origin: unknown): void => {
          if (result.candidates.length >= limits.maxOperations) throw new LocalBudgetError('candidate-budget')
          result.candidates.push({ kind, reason, knownScope, origin: scope(origin as Record<string, unknown>) })
        }
        const child = (input: UnitInput): void => enqueue(input, unit!.depth + 1)
        const env: AnalyzerEnv = {
          signal,
          domainPacks: enabledPacks,
          gap,
          operation,
          candidate,
          child,
          deadline,
          get limits() {
            return {
              ...limits,
              deadline: deadlineMs,
              timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
              maxSteps: Math.max(1, limits.maxSteps - steps),
            }
          },
          step(n = 1) {
            checkDeadline()
            steps += n
            if (steps > limits.maxSteps) throw new LocalBudgetError('step-budget')
          },
          command(executable, args, options) {
            env.step()
            if (inlineCredentialDecision([{ name: executable, args }])) result.inlineCredential = true
            resolveCommand(executable, args as (string | null)[], { ...unit!, ...options }, env)
          },
        }

        try {
          // 冷启动在预算之外完成；就绪后的解析/分析才进入 8s 紧预算。
          await awaitShellReady(unit.language)
          const source = unit.source
          if (source.kind === 'argv') {
            if (!Array.isArray(source.args)) throw new TypeError('Expected an argument vector')
            let size = typeof source.executable === 'string' ? Buffer.byteLength(source.executable) : 0
            for (const arg of source.args) {
              env.step()
              size += typeof arg === 'string' ? Buffer.byteLength(arg) + 1 : 1
              if (size > limits.maxSourceBytes) throw new LocalBudgetError('source-size')
            }
            reserve(size)
            env.command(source.executable, source.args)
            continue
          }
          const provider = providers.get(unit.language)
          // Win32 内嵌 shell 文本（os.system / child_process.exec / shell=True）诚实属于
          // `unknown` 方言；在 win32 主机上由受限的 cmd 词法器代为回答
          // （覆盖契约 §4/§6）。在其他任何地方它们保留为 no-provider 覆盖缺口（D1）。
          const cmdFallback =
            !provider &&
            source.kind === 'inline' &&
            unit.language === 'unknown' &&
            (unit.context?.domain ?? 'host') === 'host' &&
            unit.context?.platform === 'win32'
          if (!provider && !cmdFallback && source.kind !== 'package-script') {
            gap('no-provider')
            continue
          }
          if (source.kind === 'inline') {
            if (typeof source.text !== 'string') throw new TypeError('Non-text analysis input')
            reserve(Buffer.byteLength(source.text))
            scannedTexts.push(source.text)
            if (cmdFallback) {
              analyzeCmdInline(unit as unknown as Parameters<typeof analyzeCmdInline>[0], env)
              continue
            }
            await provider!.analyze(unit, env)
            continue
          }
          if (source.kind !== 'file' && source.kind !== 'package-script')
            throw new TypeError('Unsupported analysis source')
          // RR-5 边界：解释器脚本文件正文不读取也不分析。外层包装仍可见；
          // 缺失的正文是一个覆盖缺口，因此没有其他风险证据的调用才带诊断放行（R-17）。
          if (source.kind === 'file' && PROGRAM_FILE_LANGUAGES.has(unit.language)) {
            gap('script-file-body-not-analyzed', unit.origin)
            continue
          }
          if (unit.context.domain !== 'host' || (unit.context.platform && unit.context.platform !== process.platform)) {
            gap('source-domain')
            continue
          }
          const filePath = source.path as string
          const api = hostPaths(unit.context.platform ?? process.platform)
          if (!api.isAbsolute(filePath) && !api.isAbsolute(unit.context.cwd ?? '')) {
            gap('source-directory')
            continue
          }
          const filename = api.resolve(unit.context.cwd ?? api.parse(filePath).root, filePath)
          const key = JSON.stringify([filename, unit.language, source.script, unit.scriptArgs])
          if (unit.ancestors.includes(key)) {
            gap('source-cycle')
            continue
          }
          if (++files > limits.maxFiles) throw new LocalBudgetError('file-budget')
          let read: ReadSourceResult
          try {
            read = await readSource(filename, Math.min(limits.maxSourceBytes, limits.maxTotalBytes - bytes), signal)
          } catch (error) {
            signal.throwIfAborted()
            if (typeof (error as { code?: unknown } | null | undefined)?.code !== 'string') throw error
            gap('source-unreadable')
            continue
          }
          if (read.gap) {
            gap(read.gap)
            continue
          }
          reserve(read.size as number)
          scannedTexts.push(read.text as string)
          unit.ancestors = [...unit.ancestors, key]
          unit.origin = { ...unit.origin, file: filename }
          if (source.kind === 'package-script') {
            let contents: { scripts?: Record<string, unknown> } | undefined
            try {
              contents = JSON.parse(read.text as string)
            } catch {
              gap('package-manifest')
              continue
            }
            const scriptName = source.script as string
            const text =
              contents?.scripts && Object.hasOwn(contents.scripts, scriptName)
                ? contents.scripts[scriptName]
                : undefined
            if (typeof text !== 'string') {
              gap('package-script')
              continue
            }
            // 生命周期脚本与自定义脚本 shell 可能在声明的正文之外运行。
            gap('package-script-environment')
            if (unit.context.platform === 'win32') {
              gap('package-script-shell')
              continue
            }
            child({
              source: { kind: 'inline', text },
              language: 'posix',
              context: { ...unit.context, cwd: api.dirname(filename) },
            })
            continue
          }
          await provider!.analyze({ ...unit, source: { kind: 'inline', text: read.text } }, env)
        } catch (error) {
          if (!(error instanceof LocalBudgetError)) throw error
          gap(error.message)
        }
      }
      // 凭据文本扫描（规则模型「凭据防泄露」R-04）：仅当本次调用在内容动作上携带
      // 未解析的动态操作数时，才扫描实际分析的源文本；命中只会触发确认。
      // 明文不会进入结果——该标记是布尔值。
      if (
        hasUnresolvedProtectedOperand(result.operations) &&
        scannedTexts.some((text) => textMentionsCredential(text))
      ) {
        result.credentialTextMention = true
      }
      checkDeadline()
      return result
    } catch (error) {
      if (callerSignal?.aborted || lifetime.signal.aborted) throw error
      result.status = 'fault'
      gap(
        budget.signal.aborted || expired
          ? 'analysis-deadline'
          : startupFailed
            ? 'analysis-startup'
            : 'analysis-failure',
      )
      return result
    } finally {
      if (budgetTimer) clearTimeout(budgetTimer)
      // 嵌套脚本的操作归属于其调用位置，尽管它是在父语法树之后才被分析的。
      result.operations.sort((left, right) => compareOrder(order.get(left) as number[], order.get(right) as number[]))
      release?.()
    }
  }

  return {
    analyze,
    async dispose() {
      lifetime.abort()
      await Promise.all([shellAnalyzer.dispose?.(), programAnalyzer.dispose?.()])
    },
  }
}
