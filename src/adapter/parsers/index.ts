import { spawn } from 'node:child_process'
import { readFile, chmod } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { bashCommands } from './shfmt-ir.js'

/** 显式的解析器失败；调用方收到拒绝时必须拒绝执行。 */
export class ShellParseError extends Error {
  code: string
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ShellParseError'
    this.code = code
  }
}
const failure = (code: string, message: string): ShellParseError => new ShellParseError(code, message)

/**
 * 解析产出的单条命令的结构视图（对外公开、供 analysis 层直接消费）。
 * 与 shfmt-ir 的命令事实、PowerShell 校验后的应答结构兼容：只要具备 name/args，
 * 其余字段按方言各自可带（统一直译为 unknown）。
 */
export interface ParsedShellCommand {
  name: string | null
  args: (string | null)[]
  scope?: string
  words?: unknown
  redirects?: unknown
  condition?: string
  pipelineIndex?: unknown
  pipelineSource?: unknown
}

/** 解析器产出的归一化结果：命令列表与非确定原因。 */
export interface ParsedShellResult {
  commands: ParsedShellCommand[]
  unknown: string[]
}

/** 外部进程（真实 spawn 或测试注入）需要的最小结构面。 */
interface ChildLike {
  stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown }
  stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown }
  stdin: {
    write(chunk: string): unknown
    end(chunk?: string): unknown
    on(event: 'error', listener: (error: unknown) => void): unknown
  }
  on(event: string, listener: (...args: unknown[]) => void): unknown
  once(event: 'close', listener: () => void): unknown
  kill(): unknown
}

/**
 * 把 Node 的 `spawn` 适配为内部 `ChildLike`。仅做可证明的结构适配：`stdio: 'pipe'` 下
 * stdin/stdout/stderr 必然为非空流；若宿主未提供管道则直接抛错，不构造不可用的适配。
 * 返回对象按 `ChildLike` 声明的成员逐个从真实 ChildProcess 暴露，无需整体断言。
 */
function spawnWithPipes(command: string, args: string[], options: Record<string, unknown>): ChildLike {
  const child = spawn(command, args, options as Parameters<typeof spawn>[2])
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout || !stderr) {
    throw new ShellParseError('IO', 'spawned process is missing piped stdio')
  }
  return {
    stdout: { on: (event, listener) => stdout.on(event, listener) },
    stderr: { on: (event, listener) => stderr.on(event, listener) },
    stdin: {
      write: (chunk) => stdin.write(chunk),
      end: (chunk) => stdin.end(chunk),
      on: (event, listener) => stdin.on(event, listener),
    },
    on: (event, listener) => child.on(event, listener),
    once: (event, listener) => child.once(event, listener),
    kill: () => child.kill(),
  }
}

/** 解析器资源与并发预算；与既有默认值一致。 */
interface ShellParserLimits {
  timeoutMs: number
  startupTimeoutMs: number
  maxInputBytes: number
  maxOutputBytes: number
  maxConcurrent: number
  maxQueue: number
}

/** createShellParsers 的可选注入项。 */
interface ShellParserOptions extends Partial<ShellParserLimits> {
  pwshPath?: string
  spawnProcess?: (command: string, args: string[], options: Record<string, unknown>) => ChildLike
}

/** 一次 PowerShell 往返的应答（已过 validateResult 校验）。 */
interface PwshResult extends ParsedShellResult {
  reqId: number
  [key: string]: unknown
}

/** 一个在途 PowerShell 请求。 */
interface PwshRequest {
  resolve: (value: PwshResult) => void
  reject: (error: unknown) => void
  reqId: number
  child: ChildLike
  stderrBytes: number
}

/** 队列/执行中的任务；回调字段由 parse() 的 done() 闭包填充。 */
interface ParseTask {
  dialect: string
  source: string
  kill: (() => void) | null
  stopped: ShellParseError | null
  resolve: (value: ParsedShellResult) => void
  reject: (error: unknown) => void
  cancel: (error: ShellParseError) => void
  armStartup?: () => void
  armRoundTrip?: () => void
}

const LIMIT_KEYS = [
  'timeoutMs',
  'startupTimeoutMs',
  'maxInputBytes',
  'maxOutputBytes',
  'maxConcurrent',
  'maxQueue',
] as const

/** 读取并宽松收窄来自外部进程的 JSON 应答。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/**
 * 创建有界的官方 shell 解析器适配器。源码只作为 stdin 数据传入。
 * @throws {TypeError} 资源预算无效时抛出。
 */
export function createShellParsers(options: ShellParserOptions = {}) {
  // 256 KiB 输入与 8 MiB 输出覆盖工具命令，同时限制 AST 扩张。
  // timeoutMs 只约束 helper 就绪之后的一次往返；startupTimeoutMs 单独约束一次性
  // 冷启动（进程启动 + 初始化），使慢冷启动不会消耗或触发单次解析预算。
  const limits: ShellParserLimits = {
    timeoutMs: 5000,
    startupTimeoutMs: 10000,
    maxInputBytes: 262144,
    maxOutputBytes: 8388608,
    maxConcurrent: 2,
    maxQueue: 16,
    ...options,
  }
  for (const key of LIMIT_KEYS) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) throw new TypeError(`Invalid ${key}`)
  }
  const spawnProcess = options.spawnProcess ?? spawnWithPipes
  let requestSequence = 0
  let disposal: Promise<void> | null = null
  const children = new Map<ChildLike, Promise<void>>()
  function trackChild(child: ChildLike): ChildLike {
    const exited = new Promise<void>((resolve) => {
      child.once('close', () => {
        children.delete(child)
        resolve()
      })
    })
    children.set(child, exited)
    return child
  }
  let disposed = false
  let active = 0
  let pwsh: ChildLike | null = null
  let pwshRequest: PwshRequest | null = null
  let pwshBuffer = Buffer.alloc(0)
  // 一次性冷启动握手状态：就绪前到达的输出只能是就绪行，准备就绪后才接受应答。
  let pwshReady: Promise<void> | null = null
  let pwshReadyResolve: (() => void) | null = null
  let pwshReadyReject: ((error: unknown) => void) | null = null
  let pwshIsReady = false
  let pwshStartupTimer: ReturnType<typeof setTimeout> | null = null
  // 同一时刻只允许一个 PowerShell 请求在途（含就绪等待），避免多个任务抢占单一 helper。
  let pwshBusy = false
  const queue: ParseTask[] = []
  const running = new Set<ParseTask>()

  function settleReady(error?: unknown): void {
    if (pwshStartupTimer) {
      clearTimeout(pwshStartupTimer)
      pwshStartupTimer = null
    }
    const reject = pwshReadyReject
    const resolve = pwshReadyResolve
    pwshReadyResolve = null
    pwshReadyReject = null
    if (error) {
      pwshIsReady = false
      reject?.(error)
    } else {
      resolve?.()
    }
  }

  function stopPwsh(error?: unknown): void {
    const child = pwsh
    pwsh = null
    pwshBuffer = Buffer.alloc(0)
    // 就绪等待中的 helper 被终止时，用既有错误 fail-closed 拒绝就绪，不挂死。
    if (pwshReady) settleReady(error ?? failure('EXIT', 'PowerShell parser exited'))
    if (pwshRequest) {
      const request = pwshRequest
      pwshRequest = null
      request.reject(error)
    }
    child?.kill()
  }

  function ensurePwsh(): { child: ChildLike; ready: Promise<void> } {
    if (pwsh) return { child: pwsh, ready: pwshReady! }
    const child = trackChild(
      spawnProcess(
        options.pwshPath ?? 'pwsh',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-File',
          fileURLToPath(new URL('./powershell-helper.ps1', import.meta.url)),
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      ),
    )
    pwsh = child
    pwshBuffer = Buffer.alloc(0)
    pwshIsReady = false
    pwshReady = new Promise<void>((resolve, reject) => {
      pwshReadyResolve = resolve
      pwshReadyReject = reject
    })
    // 就绪等待本身不能泄漏为未处理的拒绝：每个等待方都会自行处理该 Promise。
    pwshReady.catch(() => {})
    // 冷启动预算独立于单次解析预算：初始化超时即 fail-closed 终止 helper。
    pwshStartupTimer = setTimeout(
      () => stopPwsh(failure('STARTUP_TIMEOUT', 'PowerShell helper startup deadline exceeded')),
      limits.startupTimeoutMs,
    )
    child.stdout.on('data', (chunk: Buffer) => {
      if (pwsh !== child) return
      pwshBuffer = Buffer.concat([pwshBuffer, chunk])
      // 就绪后的输出受单次输出预算约束；就绪前的握手行不占用该预算。
      if (pwshIsReady && pwshBuffer.length > limits.maxOutputBytes)
        return stopPwsh(failure('OUTPUT_LIMIT', 'PowerShell output exceeded budget'))
      while (true) {
        const newline = pwshBuffer.indexOf(10)
        if (newline < 0) {
          // 就绪行本身不占用单次输出预算，但为防无界增长仍设独立上限。
          if (!pwshIsReady && pwshBuffer.length > Math.max(limits.maxOutputBytes, 4096))
            stopPwsh(failure('OUTPUT_LIMIT', 'PowerShell helper handshake exceeded budget'))
          return
        }
        const line = pwshBuffer.subarray(0, newline).toString('utf8')
        pwshBuffer = pwshBuffer.subarray(newline + 1)
        if (!pwshIsReady) {
          let handshake: unknown
          try {
            handshake = JSON.parse(line)
          } catch {
            return stopPwsh(failure('PROTOCOL', 'Invalid PowerShell helper handshake'))
          }
          if (asRecord(handshake)?.ready !== true)
            return stopPwsh(failure('PROTOCOL', 'Unexpected PowerShell output before ready'))
          pwshIsReady = true
          settleReady(null)
          continue
        }
        const request = pwshRequest
        if (!request) return stopPwsh(failure('PROTOCOL', 'Unsolicited PowerShell output'))
        pwshRequest = null
        try {
          const result = JSON.parse(line) as unknown
          const record = asRecord(result)
          if (record?.reqId !== request.reqId || request.child !== child)
            throw failure('PROTOCOL', 'PowerShell response request identity mismatch')
          const validated = validateResult(result)
          if (pwshBuffer.length) throw failure('PROTOCOL', 'Extra PowerShell output')
          request.resolve({ ...validated, reqId: request.reqId })
        } catch (error) {
          request.reject(
            error instanceof ShellParseError ? error : failure('PROTOCOL', 'Invalid PowerShell parser response'),
          )
          stopPwsh(failure('PROTOCOL', 'Invalid PowerShell parser response'))
        }
        return
      }
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (pwsh !== child || !pwshRequest || pwshRequest.child !== child) return
      pwshRequest.stderrBytes += chunk.length
      if (pwshRequest.stderrBytes > limits.maxOutputBytes)
        stopPwsh(failure('OUTPUT_LIMIT', 'PowerShell diagnostics exceeded budget'))
    })
    child.on('error', (error) => {
      if (pwsh === child)
        stopPwsh(new ShellParseError('UNAVAILABLE', 'PowerShell parser unavailable', { cause: error }))
    })
    child.on('exit', () => {
      if (pwsh === child) stopPwsh(failure('EXIT', 'PowerShell parser exited'))
    })
    child.stdin.on('error', (error) => {
      if (pwsh === child) stopPwsh(new ShellParseError('IO', 'PowerShell parser input failed', { cause: error }))
    })
    return { child, ready: pwshReady }
  }

  async function parseBash(source: string, task: ParseTask): Promise<ParsedShellResult> {
    const manifestPath = fileURLToPath(new URL('../../../vendor/shfmt/manifest.json', import.meta.url))
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      binaries: Record<string, { file: string; sha256: string } | undefined>
    }
    const entry = manifest.binaries[`${process.platform}-${process.arch}`]
    if (!entry) throw failure('UNAVAILABLE', 'Unsupported shfmt platform')
    const binaryPath = fileURLToPath(new URL(`../../../vendor/shfmt/${entry.file}`, import.meta.url))
    let binary: Buffer
    try {
      binary = await readFile(binaryPath)
    } catch (error) {
      throw new ShellParseError('UNAVAILABLE', 'Local shfmt binary unavailable', { cause: error })
    }
    if (createHash('sha256').update(binary).digest('hex') !== entry.sha256)
      throw failure('INTEGRITY', 'shfmt SHA256 mismatch')
    // Windows 上的 npm 打包会丢失 Unix 可执行位；仅对已校验的二进制恢复。
    if (process.platform !== 'win32') await chmod(binaryPath, 0o755)
    if (task.stopped) throw task.stopped
    // `-ln` 选择语言方言：bash 或 posix（shfmt 的 POSIX 模式）。绝不猜测。
    const languageDialect = task.dialect === 'posix' ? 'posix' : 'bash'
    const text = await new Promise<string>((resolve, reject) => {
      const child = trackChild(
        spawnProcess(binaryPath, ['-ln', languageDialect, '--to-json'], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      )
      task.kill = () => child.kill()
      const chunks: Buffer[] = []
      let size = 0
      let diagnostics = 0
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limits.maxOutputBytes) {
          reject(failure('OUTPUT_LIMIT', 'shfmt output exceeded budget'))
          child.kill()
        } else chunks.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        diagnostics += chunk.length
        if (diagnostics > limits.maxOutputBytes) {
          reject(failure('OUTPUT_LIMIT', 'shfmt diagnostics exceeded budget'))
          child.kill()
        }
      })
      child.on('error', (error) => reject(new ShellParseError('UNAVAILABLE', 'shfmt unavailable', { cause: error })))
      child.on('close', (code) =>
        code === 0
          ? resolve(Buffer.concat(chunks).toString('utf8'))
          : reject(failure('SYNTAX', 'shfmt rejected shell input')),
      )
      child.stdin.on('error', (error) => reject(new ShellParseError('IO', 'shfmt input failed', { cause: error })))
      child.stdin.end(source)
    })
    try {
      return bashCommands(JSON.parse(text))
    } catch (error) {
      if (error instanceof ShellParseError) throw error
      throw new ShellParseError('PROTOCOL', 'Invalid shfmt AST', { cause: error })
    }
  }

  function pump(): void {
    if (disposed) return
    for (let i = 0; i < queue.length && active < limits.maxConcurrent;) {
      const task = queue[i]
      // 单一 helper：就绪等待或在途请求期间，其他 PowerShell 任务保持排队。
      if (task.dialect === 'powershell' && pwshBusy) {
        i++
        continue
      }
      queue.splice(i, 1)
      active++
      running.add(task)
      let work: Promise<ParsedShellResult>
      if (task.dialect === 'bash' || task.dialect === 'posix') {
        work = parseBash(task.source, task)
      } else {
        pwshBusy = true
        // 任务真正出队、开始等待 helper 就绪时才武装冷启动计时器，排除排队等待时间。
        task.armStartup?.()
        work = new Promise<PwshResult>((resolve, reject) => {
          const { child, ready } = ensurePwsh()
          const reqId = ++requestSequence
          // 取消语义区分两个阶段：
          //  - 已持有在途请求：终止共享 helper（其应答状态已不可信），由所有等待方 fail-closed。
          //  - 仍在等待就绪：只拒绝本任务，不拆共享 helper，避免一个取消把其他等待就绪的
          //    任务一并打断（否则它们会被迫重启冷启动，放大总时长）。
          task.kill = () => {
            if (pwsh === child && pwshRequest?.reqId === reqId)
              stopPwsh(task.stopped ?? failure('CANCELLED', 'PowerShell request cancelled'))
            else reject(task.stopped ?? failure('CANCELLED', 'PowerShell request cancelled'))
          }
          ready.then(
            () => {
              if (task.stopped) return reject(task.stopped)
              if (pwsh !== child) return reject(task.stopped ?? failure('EXIT', 'PowerShell parser exited'))
              // 就绪后才开始单次往返计时：冷启动时间不进入该预算。
              task.armRoundTrip?.()
              pwshRequest = { resolve, reject, reqId, child, stderrBytes: 0 }
              child.stdin.write(`${JSON.stringify({ reqId, source: task.source })}\n`)
            },
            (error) => reject(error),
          )
        })
      }
      work.then(task.resolve, task.reject).finally(() => {
        active--
        running.delete(task)
        if (task.dialect === 'powershell') pwshBusy = false
        pump()
      })
    }
  }

  return {
    /** 将执行语法解析为字面/动态命令 IR，或显式拒绝。 */
    async parse(
      dialect: string,
      source: string,
      { signal }: { signal?: AbortSignal } = {},
    ): Promise<ParsedShellResult> {
      if (disposed) throw failure('DISPOSED', 'Shell parsers disposed')
      if (dialect === 'pwsh') dialect = 'powershell'
      if (!['bash', 'powershell', 'posix'].includes(dialect)) throw failure('DIALECT', 'Unsupported shell dialect')
      if (typeof source !== 'string' || Buffer.byteLength(source) > limits.maxInputBytes)
        throw failure('INPUT_LIMIT', 'Shell input exceeded budget or is not text')
      if (signal?.aborted) throw failure('CANCELLED', 'Shell parsing cancelled')
      if (queue.length >= limits.maxQueue) throw failure('BUSY', 'Shell parser queue full')
      return new Promise<ParsedShellResult>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const task = {
          dialect,
          source,
          kill: null,
          stopped: null,
          resolve: done(resolve),
          reject: done(reject),
        } as ParseTask
        function done<T>(callback: (value: T) => void): (value: T) => void {
          return (value: T) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', abort)
            callback(value)
          }
        }
        function stop(error: ShellParseError): void {
          task.stopped = error
          const index = queue.indexOf(task)
          if (index >= 0) queue.splice(index, 1)
          task.kill?.()
          task.reject(error)
        }
        const abort = (): void => stop(failure('CANCELLED', 'Shell parsing cancelled'))
        // 单次往返预算：PowerShell 任务在 helper 就绪后才开始计时（见 pump），冷启动阶段
        // 改由 startupTimeoutMs 独立约束；bash/posix 无持久 helper，立即计时。
        const armRoundTrip = (): void => {
          clearTimeout(timer)
          timer = setTimeout(() => stop(failure('TIMEOUT', 'Shell parser deadline exceeded')), limits.timeoutMs)
        }
        // 冷启动预算：仅在任务真正出队、开始等待 helper 就绪时武装（见 pump），不把排队
        // 等待计入单任务冷启动预算。排队期间的时长由队列上限与调用方整体预算约束。
        const armStartup = (): void => {
          clearTimeout(timer)
          timer = setTimeout(
            () => stop(failure('STARTUP_TIMEOUT', 'PowerShell helper startup deadline exceeded')),
            limits.startupTimeoutMs,
          )
        }
        if (dialect === 'powershell') {
          task.armStartup = armStartup
          task.armRoundTrip = armRoundTrip
        } else {
          armRoundTrip()
        }
        task.cancel = stop
        signal?.addEventListener('abort', abort, { once: true })
        queue.push(task)
        pump()
      })
    },
    /**
     * 触发并等待持久 PowerShell helper 就绪（一次性冷启动）。冷启动失败会拒绝，
     * 供上层在分析预算之外预热，从而把冷启动与每次解析/分析截止解耦。
     */
    async warmup(): Promise<void> {
      if (disposed) throw failure('DISPOSED', 'Shell parsers disposed')
      await ensurePwsh().ready
    },
    /** 返回持久 helper 的就绪 Promise；尚无 helper 时触发创建。失败会拒绝。 */
    ready(): Promise<void> {
      if (disposed) return Promise.reject(failure('DISPOSED', 'Shell parsers disposed'))
      return ensurePwsh().ready
    },
    /** 拒绝排队中/进行中的请求并终止持久 helper。 */
    dispose(): Promise<void> {
      if (disposal) return disposal
      disposed = true
      for (const task of [...queue, ...running]) task.cancel(failure('DISPOSED', 'Shell parsers disposed'))
      queue.length = 0
      stopPwsh(failure('DISPOSED', 'Shell parsers disposed'))
      const exits = [...children.values()]
      for (const child of children.keys()) child.kill()
      disposal = new Promise<void>((resolve, reject) => {
        // 两秒限制请求终止后的进程拆除时间。
        const timer = setTimeout(() => reject(failure('DISPOSE_TIMEOUT', 'Shell parser process did not exit')), 2000)
        Promise.all(exits).then(() => {
          clearTimeout(timer)
          resolve()
        })
      })
      return disposal
    },
  }
}

function validateResult(result: unknown): ParsedShellResult {
  const record = asRecord(result)
  if (record?.error) throw failure('SYNTAX', String(record.error))
  if (!record || !Array.isArray(record.commands) || !Array.isArray(record.unknown))
    throw failure('PROTOCOL', 'Malformed parser result')
  const unknownReasons = record.unknown as unknown[]
  if (unknownReasons.some((reason) => typeof reason !== 'string')) throw failure('PROTOCOL', 'Malformed parser result')
  const commands: ParsedShellCommand[] = []
  for (const rawCommand of record.commands as unknown[]) {
    const command = asRecord(rawCommand)
    if (
      !command ||
      !(command.name === null || typeof command.name === 'string') ||
      !Array.isArray(command.args) ||
      (command.args as unknown[]).some((arg) => arg !== null && typeof arg !== 'string')
    )
      throw failure('PROTOCOL', 'Malformed command')
    // 走到这里：name 为 string|null、args 为 (string|null)[]；以下为结构化构造。
    const name = command.name as string | null
    const args = command.args as (string | null)[]
    if (command.scope !== undefined && typeof command.scope !== 'string')
      throw failure('PROTOCOL', 'Malformed command scope')
    // PowerShell 管道溯源（DSR-031 决定 9）。可选新字段；非 PowerShell 方言会省略它们，
    // 因此仅在其被设置时校验其存在。
    if (
      command.pipelineIndex !== undefined &&
      (!Number.isSafeInteger(command.pipelineIndex) || (command.pipelineIndex as number) < 0)
    )
      throw failure('PROTOCOL', 'Malformed command pipeline index')
    if (
      command.pipelineSource !== undefined &&
      command.pipelineSource !== null &&
      typeof command.pipelineSource !== 'string'
    )
      throw failure('PROTOCOL', 'Malformed command pipeline source')
    if (
      command.redirects !== undefined &&
      (!Array.isArray(command.redirects) ||
        (command.redirects as unknown[]).some((rawRedirect) => {
          const redirect = asRecord(rawRedirect)
          return (
            !redirect ||
            typeof redirect.operator !== 'string' ||
            !(redirect.target === null || typeof redirect.target === 'string') ||
            (redirect.heredoc !== undefined && typeof redirect.heredoc !== 'boolean')
          )
        }))
    )
      throw failure('PROTOCOL', 'Malformed redirection')
    commands.push({ ...command, name, args })
  }
  return { commands, unknown: unknownReasons.filter((reason): reason is string => typeof reason === 'string') }
}
