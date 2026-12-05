// Git 只读探测的共享基础设施（#12）。
//
// 所有证据/Git 探测调用点共用同一套环境净化与超时推导，避免在多处重复实现（曾散落于
// git-evidence / disposable-evidence / evidence/git-proof / evidence/identity / evidence/inventory）。
// 只读约束：净化继承的 GIT_* 覆盖、禁用终端提示与惰性拉取、禁用系统属性；绝不在日志打印环境。
// 该模块只提供纯工具，不自行执行命令，也不放宽任何调用点的只读限制。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

/** 环境净化选项。 */
export interface GitEnvironmentOptions {
  /** 把 pathspec 当字面量（禁止 glob 扩大/缩小查询范围）。默认 false。 */
  literalPathspec?: boolean
}

/** 返回一份适合只读 Git 探测的净化环境副本。 */
export function createGitEnvironment({ literalPathspec = false }: GitEnvironmentOptions = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  env.GIT_ATTR_NOSYSTEM = '1'
  if (literalPathspec) env.GIT_LITERAL_PATHSPECS = '1'
  return env
}

/** 由计划截止时间推导逐调用超时：有界到 `capMs`；`zeroWhenExpired` 为真时过期返回 0，
 * 否则下限 1ms。无有限 deadline 时直接用 `capMs`。 */
export function gitTimeoutRemaining(
  deadlineAt: number | undefined,
  capMs: number,
  { zeroWhenExpired = false }: { zeroWhenExpired?: boolean } = {},
): number {
  const remaining = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : capMs
  if (remaining <= 0) return zeroWhenExpired ? 0 : 1
  return Math.max(1, Math.min(capMs, remaining))
}

/** 只读调用一次 `git`（argv 由调用方给出，必须是只读子命令），返回归一化后的 stdout 字符串。
 * 失败的退出码/超时/取消由 `execFile` 以异常抛出，调用方各自映射为其探测结果语义（不吞错）。
 * 集中此处，避免各探测模块重复 `execFile` 启动样板（#12）。 */
export async function runGitCli(
  argv: string[],
  options: { timeout: number; maxBuffer?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
): Promise<string> {
  const { stdout } = await runFile('git', argv, { shell: false, windowsHide: true, ...options })
  return typeof stdout === 'string' ? stdout : String(stdout ?? '')
}

/** checkout 歧义 ref 探测的逐调用超时上限与输出上限。 */
const CHECKOUT_TIMEOUT_MS = 10_000
const CHECKOUT_MAX_BUFFER = 1 << 20

/** 读取错误的 `code`（回退 `name`），且不收窄 catch 值。 */
function probeErrorCode(error: unknown): unknown {
  const value = error as { code?: unknown; name?: unknown } | null | undefined
  return value?.code ?? value?.name
}

/** `name` 在 `cwd` 中是否为 ref（分支/标签/提交）：只读 `rev-parse --verify --quiet`。
 * 解析为提交（退出 0 且有输出）→ `{state:'ref'}`；不解析（退出 1/空输出）→ `{state:'not-ref'}`；
 * 真实失败或错过截止时间 → `{state:'unknown'}`（失败关闭）。集中此只读探测（#12）。 */
export async function checkoutRefState({
  cwd,
  name,
  deadlineAt,
  signal,
  run,
}: {
  cwd: string
  name: string
  deadlineAt: number
  signal?: AbortSignal
  run?: (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>
}): Promise<{ state: string; reason?: string }> {
  const timeout = gitTimeoutRemaining(deadlineAt, CHECKOUT_TIMEOUT_MS, { zeroWhenExpired: true })
  if (timeout === 0) return { state: 'unknown', reason: 'deadline' }
  const argv = ['-C', cwd, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`]
  try {
    const stdout =
      typeof run === 'function'
        ? String((await run(argv, { timeout })).stdout ?? '')
        : await runGitCli(argv, { timeout, maxBuffer: CHECKOUT_MAX_BUFFER, signal, env: createGitEnvironment() })
    return stdout.trim() !== '' ? { state: 'ref' } : { state: 'not-ref' }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const code = probeErrorCode(error)
    if (code === 1) return { state: 'not-ref' }
    return { state: 'unknown', reason: code != null ? `rev-parse exit ${String(code)}` : 'rev-parse failed' }
  }
}
