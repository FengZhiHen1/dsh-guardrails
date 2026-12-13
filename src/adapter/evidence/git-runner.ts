// Git 只读探测的共享基础设施。
//
// 所有证据/Git 探测调用点共用同一套环境净化、超时推导、有界执行与可注入 runner 契约，
// 避免在多处重复实现（曾散落于 git-evidence / disposable-evidence / evidence/git-proof /
// evidence/identity / evidence/inventory）。
//
// 本模块会启动真实子进程（`git`），不是“纯工具”：它集中“如何有界地跑一次只读 git 探测”
// （净化环境、有界超时、有界输出缓冲、取消信号），但绝不自行授权或放宽任何调用点的只读
// 限制。只读约束：净化继承的 GIT_* 覆盖、禁用终端提示与惰性拉取、禁用系统属性；绝不在
// 日志打印环境。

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
 * 这是生产默认 runner；与注入 runner 接收同一 `GitRunOptions`。 */
export async function runGitCli(argv: string[], options: GitRunOptions): Promise<string> {
  const { stdout } = await runFile('git', argv, { shell: false, windowsHide: true, ...options })
  return typeof stdout === 'string' ? stdout : String(stdout ?? '')
}

/**
 * 一次有界探测调用的选项：真实 runner 与注入 runner 收到**同一对象**，两者据此共享
 * 超时、取消、输出上限与净化环境语义。`timeout` 必填，其余由调用方按需给出。
 */
export interface GitRunOptions {
  timeout: number
  signal?: AbortSignal
  maxBuffer?: number
  env?: NodeJS.ProcessEnv
}

/**
 * 注入的 git runner（测试用）：接收 git argv 与 `GitRunOptions`，解析出 `{ stdout?: unknown }`。
 * 生产默认实现是 `runGitCli`（同一 `GitRunOptions`）。测试用它确定性地驱动超时/失败/取消/
 * 输出路径，而**不是**另建一条无约束的调度分支——`runGitProbe` 对注入结果的取消与输出
 * 合法性校验与真实路径一致。
 */
export type GitRun = (argv: string[], options: GitRunOptions) => Promise<{ stdout?: unknown }>

/** 一次有界探测结果：`ok` 并带 stdout，或失败并带可选数字退出码 / 截止时间标志。 */
export interface ProbeResult {
  ok: boolean
  stdout?: string
  code?: number | null
  deadline?: boolean
}

/**
 * 有界只读探测的统一执行入口：真实路径以净化环境、有界超时、有界输出缓冲与取消信号
 * 启动 `git`；注入 `run` 时以**同一** `GitRunOptions` 调用它。两条路径共享超时推导
 * （`gitTimeoutRemaining`）、取消语义与结果形状。
 *
 * 统一的不变量（对真实与注入路径一致，防止异常被读成有效空结果）：
 * - 已 abort 时不启动 git，直接抛出 `signal.reason`；
 * - run 解析成功后若 signal 已 abort，仍视为取消并抛出（避免“取消后返回成功”被采纳）；
 * - 只有字符串 stdout 才算成功；非字符串（undefined/对象等异常值）归为失败 `ok:false`，
 *   绝不转换成空串、绝不冒充“已证明的空结果”；
 * - 非零退出/超时以 `{ ok:false, code }` 归一返回，由调用方映射为其探测语义。
 * 已过期截止时间不启动 git，直接返回 `{ ok:false, deadline:true }`。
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
  // 真实与注入路径收到同一选项对象，共享超时、取消、输出上限与净化环境。
  const options: GitRunOptions = { timeout, signal, maxBuffer, env }
  try {
    const result = typeof run === 'function' ? await run(argv, options) : { stdout: await runGitCli(argv, options) }
    // 取消后即使注入 run 已解析成功，也按取消处理，绝不采纳其输出。
    if (signal?.aborted) throw signal.reason ?? new Error('guardrails: git probe cancelled')
    const stdout = result.stdout
    // 只有字符串 stdout 才是可信成功；异常值（undefined/对象/数字等）归为失败，绝不读成空结果。
    if (typeof stdout !== 'string') return { ok: false, code: null, deadline: false }
    return { ok: true, stdout }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const err = error as { code?: unknown }
    return { ok: false, code: typeof err.code === 'number' ? err.code : null, deadline: false }
  }
}

/** checkout 歧义 ref 探测的逐调用超时上限与输出上限。 */
const CHECKOUT_TIMEOUT_MS = 10_000
const CHECKOUT_MAX_BUFFER = 1 << 20

/** `name` 在 `cwd` 中是否为 ref（分支/标签/提交）：只读 `rev-parse --verify --quiet`。
 * 经共享 `runGitProbe` 执行（同一有界/取消/输出上限语义）。解析为提交（退出 0 且有输出）
 * → `{state:'ref'}`；不解析（退出 1/空输出）→ `{state:'not-ref'}`；真实失败、无法解析的
 * 异常输出或错过截止时间 → `{state:'unknown'}`（失败关闭）。 */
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
  run?: GitRun
}): Promise<{ state: string; reason?: string }> {
  const argv = ['-C', cwd, 'rev-parse', '--verify', '--quiet', `${name}^{commit}`]
  const result = await runGitProbe(argv, {
    deadlineAt,
    signal,
    run,
    timeoutCapMs: CHECKOUT_TIMEOUT_MS,
    maxBuffer: CHECKOUT_MAX_BUFFER,
    env: createGitEnvironment(),
  })
  if (result.ok) return (result.stdout ?? '').trim() !== '' ? { state: 'ref' } : { state: 'not-ref' }
  if (result.deadline) return { state: 'unknown', reason: 'deadline' }
  if (result.code === 1) return { state: 'not-ref' }
  return {
    state: 'unknown',
    reason: result.code != null ? `rev-parse exit ${String(result.code)}` : 'rev-parse failed',
  }
}
