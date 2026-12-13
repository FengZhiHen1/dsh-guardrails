// Git 只读探测的共享基础设施。
//
// 所有证据/Git 探测调用点共用同一套环境净化、超时推导、有界执行与可注入 runner 契约，
// 避免在多处重复实现（曾散落于 git-evidence / disposable-evidence / evidence/git-proof /
// evidence/identity / evidence/inventory）。
// 只读约束：净化继承的 GIT_* 覆盖、禁用终端提示与惰性拉取、禁用系统属性；绝不在日志打印环境。
// 该模块只提供纯工具，不自行授权，也不放宽任何调用点的只读限制。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

const isWindows = process.platform === 'win32'

/** 环境净化选项。 */
export interface GitEnvironmentOptions {
  /** 把 pathspec 当字面量（禁止 glob 扩大/缩小查询范围）。默认 false。 */
  literalPathspec?: boolean
}

/** 返回一份适合只读 Git 探测的净化环境副本。 */
export function createGitEnvironment({ literalPathspec = false }: GitEnvironmentOptions = {}): NodeJS.ProcessEnv {
  const env = { ...process.env }
  // Windows 环境变量名大小写不敏感，`process.env` 却保留原始大小写：仅按 `GIT_` 前缀
  // 精确匹配会漏掉 `git_dir`/`Git_Dir` 等变体，而 Git 在 Windows 上仍会读取它们，
  // 从而改写被探测的仓库。Windows 上按大小写不敏感剥离；POSIX 环境变量大小写敏感，
  // 只剥离精确的 `GIT_*`。
  for (const key of Object.keys(env)) {
    if (isWindows ? key.toUpperCase().startsWith('GIT_') : key.startsWith('GIT_')) delete env[key]
  }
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

/**
 * 注入的 git runner（测试用）：接收 git argv 与调用选项（至少带 `timeout`），解析出
 * `{ stdout }`。默认 runner 启动真实 `git`。测试可据此确定性地驱动超时/失败/输出路径。
 */
export type GitRun = (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>

/** 一次有界探测结果：`ok` 并带 stdout，或失败并带可选数字退出码 / 截止时间标志。 */
export interface ProbeResult {
  ok: boolean
  stdout?: string
  code?: number | null
  deadline?: boolean
}

/**
 * 有界只读探测的统一执行入口：真实路径以净化环境、有界超时、有界输出缓冲与取消信号
 * 启动 `git`；注入 `run` 时改为调用它，使测试无需挂起进程即可覆盖超时/失败/输出上限。
 * 两条路径共享同一超时推导（`gitTimeoutRemaining`）与同一结果形状——这正是此前各探测
 * 各自实现易漂移之处（注入路径曾不透传 signal / 输出上限、worktree 真实路径曾漏传 signal）。
 *
 * 失败（非零退出/超时/取消）以 `{ ok:false, code }` 归一返回，由调用方映射为其探测语义；
 * 取消沿用调用方语义：已 abort 时重新抛出 signal.reason。已过期截止时间不启动 git，
 * 直接返回 `{ ok:false, deadline:true }`。
 */
export async function runGitProbe(
  argv: string[],
  {
    deadlineAt,
    signal,
    run,
    timeoutCapMs,
    maxBuffer,
    env,
  }: {
    deadlineAt?: number
    signal?: AbortSignal
    run?: GitRun
    timeoutCapMs: number
    maxBuffer: number
    env: NodeJS.ProcessEnv
  },
): Promise<ProbeResult> {
  // 前中止：不启动任何 git（真实或注入），直接以取消原因抛出，与各探测模块的取消语义一致。
  if (signal?.aborted) throw signal.reason ?? new Error('guardrails: git probe cancelled')
  const timeout = gitTimeoutRemaining(deadlineAt, timeoutCapMs, { zeroWhenExpired: true })
  if (timeout === 0) return { ok: false, code: null, deadline: true }
  try {
    let stdout: unknown
    if (typeof run === 'function') {
      stdout = (await run(argv, { timeout })).stdout
    } else {
      stdout = await runGitCli(argv, { timeout, maxBuffer, signal, env })
    }
    return { ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout ?? '') }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const err = error as { code?: unknown }
    return { ok: false, code: typeof err.code === 'number' ? err.code : null, deadline: false }
  }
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
