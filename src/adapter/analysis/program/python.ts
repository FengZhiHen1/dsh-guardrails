// python — Python 程序提供方的运行时发现与辅助协议。
//
// 受检源码只作为 stdlib-ast 辅助脚本（python-ast-helper.py）的 stdin 数据；绝不
// 执行。每个单元以一次性 `python -I -B <helper>` 进程派生该辅助脚本，受
// env.limits（timeoutMs、maxInputBytes、maxOutputBytes）约束。
//
// 运行时发现是显式优先的，且绝不猜测策略 shim：
// 1. options.pythonExecutable（字符串或 [exe, ...args]），
// 2. process.env.DSH_GUARDRAILS_PYTHON，
// 3. PATH 上的裸 `python3`（有意不探测 `python`：在受管主机上它可能是本地策略
//    shim，而非真正的解释器），
// 4. Windows 上的 `py -3`，
// 5. uv 管理的解释器安装（标准 uv 数据位置）。
// 只有在 `--version` 以 0 退出后才接受一个候选。
//
// 失败语义（按共享失败表区分）：
// - 可执行文件缺失（无候选探测、spawn ENOENT） -> 类型 'no-python-runtime'
// - 运行时存在但解析子进程失败（非零退出、超时、协议损坏） -> 类型 'parser-failed'
// - 源码解析失败（辅助脚本报告 SyntaxError） -> 事实覆盖缺口 'parse-failed'

import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import type { ProgramLimits, ProviderOutcome } from './common.js'

const HELPER_PATH = fileURLToPath(new URL('./python-ast-helper.py', import.meta.url))
const PROBE_TIMEOUT_MS = 3000

/** 一个已解析的 Python 解释器候选（可执行文件 + 前导 argv）。 */
export interface PythonCandidate {
  executable: string
  args: string[]
}

export class RuntimeAbsent extends Error {
  absent: boolean
  constructor(detail: string) {
    super(detail)
    this.name = 'RuntimeAbsent'
    this.absent = true
  }
}
export class RuntimeFailed extends Error {
  failed: boolean
  constructor(detail: string) {
    super(detail)
    this.name = 'RuntimeFailed'
    this.failed = true
  }
}

function parseExecutable(value: unknown): PythonCandidate {
  if (Array.isArray(value)) {
    if (value.length === 0 || value.some((part) => typeof part !== 'string'))
      throw new TypeError('pythonExecutable array must be non-empty strings')
    return { executable: value[0], args: value.slice(1) }
  }
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('pythonExecutable must be a string or array')
  return { executable: value, args: [] }
}

function runOnce(
  executable: string,
  args: string[],
  input: string,
  timeoutMs: number,
  maxOutputBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = Buffer.alloc(0)
    let err = Buffer.alloc(0)
    let settled = false
    // Promise 完成辅助函数：resolve 与 reject 共用一条带守卫的调用路径。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const done = (fn: (value: any) => void, value: any): void => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        fn(value)
      }
    }
    const abort = () => {
      child.kill()
      done(reject, new RuntimeFailed('cancelled'))
    }
    const timer = setTimeout(() => {
      child.kill()
      done(reject, new RuntimeFailed('deadline exceeded'))
    }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk) => {
      out = Buffer.concat([out, chunk])
      if (out.length > maxOutputBytes) {
        child.kill()
        done(reject, new RuntimeFailed('output exceeded budget'))
      }
    })
    child.stderr.on('data', (chunk) => {
      err = Buffer.concat([err, chunk])
      if (err.length > maxOutputBytes) {
        child.kill()
        done(reject, new RuntimeFailed('diagnostics exceeded budget'))
      }
    })
    child.on('error', (error) => {
      const err2 = error as NodeJS.ErrnoException
      if (err2.code === 'ENOENT' || err2.code === 'EACCES')
        done(reject, new RuntimeAbsent(`${executable}: ${err2.code}`))
      else done(reject, new RuntimeFailed(`${err2.code || err2.name}`))
    })
    child.on('close', (code) => {
      if (code !== 0)
        return done(
          reject,
          new RuntimeFailed(`exit ${code}${err.length ? ': ' + err.toString('utf8').slice(0, 200) : ''}`),
        )
      done(resolve, out.toString('utf8'))
    })
    child.stdin.on('error', () => {
      /* close 处理器负责上报失败 */
    })
    child.stdin.end(input)
  })
}

async function probe(candidate: PythonCandidate, signal?: AbortSignal): Promise<boolean> {
  try {
    await runOnce(candidate.executable, [...candidate.args, '-I', '--version'], '', PROBE_TIMEOUT_MS, 65536, signal)
    return true
  } catch (error) {
    if (error instanceof RuntimeFailed && /cancelled|deadline/.test(error.message)) return false
    return false
  }
}

async function uvCandidates(): Promise<PythonCandidate[]> {
  const roots =
    process.platform === 'win32'
      ? [path.join(process.env.APPDATA ?? '', 'uv', 'python')]
      : [path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'), 'uv', 'python')]
  const found: PythonCandidate[] = []
  for (const root of roots) {
    if (!root || path.parse(root).name === '' || !existsSync(root)) continue
    let entries: string[]
    try {
      entries = await readdir(root)
    } catch {
      continue
    }
    const versions: { major: number; minor: number; patch: number; entry: string }[] = []
    for (const entry of entries) {
      const match = /^cpython-(\d+)\.(\d+)\.(\d+)/.exec(entry)
      if (!match) continue
      versions.push({ major: +match[1], minor: +match[2], patch: +match[3], entry })
    }
    versions.sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch)
    for (const version of versions) {
      const executable =
        process.platform === 'win32'
          ? path.join(root, version.entry, 'python.exe')
          : path.join(root, version.entry, 'bin', 'python3')
      if (existsSync(executable)) found.push({ executable, args: [] })
    }
  }
  return found
}

export function createPythonProvider(options: { pythonExecutable?: unknown } = {}) {
  const explicit = options.pythonExecutable ?? process.env.DSH_GUARDRAILS_PYTHON ?? null
  let cached: PythonCandidate | null = null
  let cachedPromise: Promise<PythonCandidate> | null = null
  let disposed = false

  async function resolveRuntime(signal?: AbortSignal): Promise<PythonCandidate> {
    if (cached) return cached
    if (!cachedPromise) {
      cachedPromise = (async () => {
        const candidates: PythonCandidate[] = []
        if (explicit) candidates.push(parseExecutable(explicit))
        candidates.push({ executable: 'python3', args: [] })
        if (process.platform === 'win32') candidates.push({ executable: 'py', args: ['-3'] })
        candidates.push(...(await uvCandidates()))
        for (const candidate of candidates) {
          if (await probe(candidate, signal)) return candidate
        }
        throw new RuntimeAbsent('no probed Python runtime (explicit, python3, py -3, uv-managed)')
      })().finally(() => {
        cachedPromise = null
      })
      try {
        cached = await cachedPromise
        return cached
      } catch (error) {
        if (error instanceof RuntimeAbsent) throw error
        throw new RuntimeFailed(String((error as { message?: unknown } | null | undefined)?.message ?? error))
      }
    }
    return cachedPromise
  }

  return {
    /** 将一个内联 Python 单元解析为事实对象；抛出 RuntimeAbsent/RuntimeFailed。 */
    async analyze(
      source: string,
      {
        cwd,
        platform,
        limits,
        signal,
      }: { cwd?: unknown; platform?: unknown; limits: ProgramLimits; signal?: AbortSignal },
    ): Promise<ProviderOutcome> {
      if (disposed) throw new RuntimeFailed('provider disposed')
      const runtime = await resolveRuntime(signal)
      const request = JSON.stringify({
        source,
        cwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : null,
        platform: platform ?? null,
        // maxNodes 是共享的剩余遍历器预算；辅助脚本恰好扣减它遍历的 AST 步数，
        // 并以 `nodes` 回报。
        limits: { maxNodes: Math.min(200000, Math.max(1, limits.maxSteps)), maxFacts: 4096 },
      })
      if (signal?.aborted) throw new RuntimeFailed('cancelled')
      let output: string
      try {
        output = await runOnce(
          runtime.executable,
          [...runtime.args, '-I', '-B', HELPER_PATH],
          request,
          limits.timeoutMs,
          limits.maxOutputBytes,
          signal,
        )
      } catch (error) {
        if (error instanceof RuntimeAbsent) throw new RuntimeAbsent(error.message)
        throw new RuntimeFailed(
          error instanceof RuntimeFailed
            ? error.message
            : String((error as { message?: unknown } | null | undefined)?.message ?? error),
        )
      }
      // 辅助脚本的 stdout 是一个动态 JSON 协议边界；其形状在下方校验。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let result: any
      try {
        const newline = output.indexOf('\n')
        if (newline < 0) throw new TypeError('no JSON line')
        result = JSON.parse(output.slice(0, newline))
      } catch {
        throw new RuntimeFailed('helper protocol damage (invalid JSON)')
      }
      if (result && result.ok === false) {
        if (result.error === 'syntax') {
          return {
            facts: [
              {
                t: 'gap',
                kind: 'parse-failed',
                detail: result.message ?? 'source failed to parse',
                line: Number.isInteger(result.line) ? result.line : undefined,
              },
            ],
            truncated: null,
            stepsUsed: 0,
          }
        }
        throw new RuntimeFailed(`helper error: ${result.error}`)
      }
      if (!result || result.ok !== true || !Array.isArray(result.facts))
        throw new RuntimeFailed('helper protocol damage (invalid result)')
      return {
        facts: result.facts,
        truncated: result.truncated ?? null,
        stepsUsed: Number.isInteger(result.nodes) ? result.nodes : 0,
      }
    },
    dispose() {
      disposed = true
      cached = null
      cachedPromise = null
    },
  }
}
