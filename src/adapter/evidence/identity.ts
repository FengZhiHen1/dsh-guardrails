// identity.js — evidence 适配器的灾难身份观察。
//
// 规则 id 来自 docs/technical-details/规则模型.md「规则目录」：只有灾难身份才可成为无条件拒绝，
// 因此此处每个结论都是失败关闭的——未经证明或含糊的探测不产生任何身份，绝不猜测。
//
// 身份与资源边界：
// - 仅只读探测：realpath/stat、有界 /proc 读取、有界的只读 `git rev-parse`。
//   被分析的命令文本是数据；此处不执行它，也没有任何探测修改状态。
// - 每次探测都受共享截止时间、共享扫描预算（consume）与调用方 signal 的约束。原生元数据调用
//   无法逐个中止，因此调用方（index.js）把整个收集过程包进一个截止时间竞速。
// - 身份按域限定：这些宿主机探测只对匹配宿主平台上 `domain: 'host'` 的操作作答。
//   `domain: 'fs'` 目标保持不透明，其他域绝不用宿主机观察来探测。
// - 系统树身份要求真实宿主机身份的证明（Windows 上是内核镜像，Linux 上是 init 根身份）；
//   在容器/chroot 内，同样的路径只是普通目录，不产生任何身份。

import fs from 'node:fs/promises'
import path from 'node:path'
import type { Stats } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readChunksToEof } from '../mount-boundary.js'
import { matchWindowsDevice, observeWindowsDevices, type WindowsInventory } from '../windows-devices.js'
import { comparable } from './internal.js'

const runFile = promisify(execFile)

/** 注入的 git runner（测试用）。 */
type GitRun = (argv: string[], options: { timeout: number }) => Promise<{ stdout?: unknown }>

/** metadataProbe 的结果：known 并带 realpath+stat，或显式的 unknown code。 */
type MetadataResult = { state: 'known'; path: string; stat: Stats } | { state: 'unknown'; code: string }

export const RULES = Object.freeze({
  device: 'catastrophic.device',
  root: 'catastrophic.root',
  gitMetadata: 'catastrophic.git-metadata',
  gitHistory: 'catastrophic.git-history',
})

const MAX_MOUNTINFO_BYTES = 1 << 20

function withinDeadline(deadlineAt?: number): boolean {
  return !Number.isFinite(deadlineAt) || Date.now() <= (deadlineAt as number)
}

/** 同时做 realpath + stat；失败变为显式 unknown，绝不成为身份。 */
export async function metadataProbe(
  target: unknown,
  { signal }: { signal?: AbortSignal } = {},
): Promise<MetadataResult> {
  try {
    const [realPath, stat] = await Promise.all([fs.realpath(target as string), fs.stat(target as string)])
    return { state: 'known', path: realPath, stat }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    const err = error as { code?: unknown }
    return {
      state: 'unknown',
      code: typeof err.code === 'string' ? err.code : String(err.code ?? (error as Error).name),
    }
  }
}

/**
 * 观察宿主机系统树（OS 根与核心结构路径）。当无法证明宿主机身份时返回 []——空结果表示
 * “未经证明”，而非“没有系统树”。Windows：通过内核镜像校验 %SystemRoot%。Linux：/proc/1
 * 根身份，拒绝容器/overlay 挂载。两种遍历都消耗共享预算。
 */
export async function observeSystemTrees({
  signal,
  consume,
  deadlineAt,
}: { signal?: AbortSignal; consume?: () => boolean; deadlineAt?: number } = {}): Promise<string[]> {
  const gate = () => {
    if (signal?.aborted || !withinDeadline(deadlineAt)) return false
    return typeof consume !== 'function' || consume() === true
  }
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    if (!root || !path.isAbsolute(root) || !gate()) return []
    const system = await metadataProbe(root, { signal })
    const kernel = await metadataProbe(path.join(root, 'System32', 'ntoskrnl.exe'), { signal })
    // 内核镜像证明该根是真实宿主机 OS 树，而非挂载的副本。
    if (system.state !== 'known' || kernel.state !== 'known' || !kernel.stat.isFile()) return []
    return [path.parse(system.path).root, system.path, path.join(system.path, 'System32')]
  }
  if (process.platform !== 'linux') return []
  // 容器/chroot 身份不是宿主机身份。含糊的根保持未证明。
  try {
    if (!gate()) return []
    const handle = await fs.open('/proc/self/mountinfo', 'r')
    let body
    try {
      body = await readChunksToEof({
        read: (buffer, length, position) => handle.read(buffer, 0, length, position),
        consume,
        deadlineAt,
        signal,
        maxBytes: MAX_MOUNTINFO_BYTES,
      })
    } finally {
      // 除句柄已关闭之外的关闭错误都是真实的，必须暴露。
      try {
        await handle.close()
      } catch (error) {
        // eslint-disable-next-line no-unsafe-finally
        if ((error as { code?: unknown })?.code !== 'EBADF') throw error
      }
    }
    if (body === null) return []
    if (/ - overlay |\/docker\/|\/containers\/|\/kubepods\//.test(body)) return []
    if (!gate()) return []
    const [initRoot, ownRoot] = await Promise.all([
      metadataProbe('/proc/1/root', { signal }),
      metadataProbe('/', { signal }),
    ])
    if (
      initRoot.state !== 'known' ||
      ownRoot.state !== 'known' ||
      initRoot.stat.ino !== ownRoot.stat.ino ||
      initRoot.stat.dev !== ownRoot.stat.dev
    )
      return []
    return ['/', '/usr', '/etc', '/boot', '/bin', '/sbin', '/lib', '/lib64']
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    // 缺少 procfs 或权限限制无法证明宿主机身份。
    if (typeof (error as { code?: unknown })?.code !== 'string') throw error
    return []
  }
}

/**
 * 纯匹配器：当解析后的目标 realpath 恰好是宿主机系统树路径之一（整树破坏）时为 true。
 * 仅做相等比较——删除树内单个文件是普通删除，不是灾难身份。仅在 Windows 上折叠大小写，
 * 那里两侧都是 realpath，折叠不会合并不同目录。
 */
export function matchSystemTree(trees: unknown, realPath: unknown, windows = process.platform === 'win32'): boolean {
  if (!Array.isArray(trees) || typeof realPath !== 'string') return false
  const target = comparable(realPath, windows)
  return trees.some((tree) => comparable(tree, windows) === target)
}

function gitEnvironment() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  // 净化后的环境，使 GIT_* 覆盖不能改写我们要探测的仓库。
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

/**
 * 对 `cwd` 的真实 Git 公共目录（跨 worktree 共享的仓库主体）进行有界只读探测。
 * 返回绝对真实路径；当没有仓库、Git 不可用、探测超时或答案无法校验时返回 null。
 * `run` 注入受控的探测 runner（测试用）；它接收 argv。
 */
export async function gitCommonDir({
  cwd,
  signal,
  deadlineAt,
  run,
}: { cwd?: string; signal?: AbortSignal; deadlineAt?: number; run?: GitRun } = {}): Promise<string | null> {
  if (!withinDeadline(deadlineAt)) return null
  const argv = ['-C', cwd as string, 'rev-parse', '--path-format=absolute', '--git-common-dir']
  try {
    let stdout
    if (typeof run === 'function') {
      stdout = (await run(argv, { timeout: 5_000 })).stdout
    } else {
      ;({ stdout } = await runFile('git', argv, {
        shell: false,
        windowsHide: true,
        timeout: Math.max(
          1,
          Math.min(Number.isFinite(deadlineAt) ? (deadlineAt as number) - Date.now() : 5_000, 5_000),
        ),
        maxBuffer: 32768,
        signal,
        env: gitEnvironment(),
      }))
    }
    const result = await metadataProbe(String(stdout).trim(), { signal })
    return result.state === 'known' && result.stat.isDirectory() ? result.path : null
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    // 无仓库 / Git 不可用 / 预算耗尽：unknown，绝不成为身份。
    return null
  }
}

/** Windows 设备命名空间路径指向物理磁盘或卷，而非某个条目。 */
const WINDOWS_DEVICE_PATH = /^\\\\\.\\(?:PhysicalDrive(\d+)|([A-Za-z]):)$/u

/** 当目标可能指向真实存储硬件并值得做设备探测时为 true。 */
export function isDeviceNamespacePath(value: unknown, platform: unknown): boolean {
  if (platform === 'win32') return /^\\\\\.\\/u.test(String(value))
  if (platform === 'linux') return String(value).startsWith('/dev/')
  return false
}

/**
 * 为选择器形状的设备事实（{diskNumber} | {driveLetter}）给出已校验身份：仅当只读 Storage
 * 盘存证明是物理（非虚拟、在线）磁盘时才算作身份；否则结果为 null，不记录任何身份。
 */
export async function observeDeviceSelectorIdentity({
  selector,
  windowsInventory,
  signal,
  deadlineAt,
}: {
  selector?: unknown
  windowsInventory?: WindowsInventory
  signal?: AbortSignal
  deadlineAt?: number
} = {}): Promise<string | null> {
  if (process.platform !== 'win32' || !selector) return null
  const inventory =
    windowsInventory ??
    (await observeWindowsDevices({
      signal,
      timeout: withinDeadline(deadlineAt) ? Math.max(1, (deadlineAt as number) - Date.now()) : 0,
    }))
  const verdict = matchWindowsDevice(
    selector as { diskNumber?: number; driveLetter?: string } | null | undefined,
    inventory,
  )
  return verdict?.identity === 'host-physical-device' ? 'host-physical-device' : null
}

/**
 * Windows 设备命名空间目标的灾难身份。仅当只读 Storage 盘存证明是物理（非虚拟、在线）磁盘时
 * 才算作身份；否则结果为 null，不记录任何身份（失败关闭）。
 */
export async function observeDeviceIdentity({
  target,
  windowsInventory,
  signal,
  deadlineAt,
}: { target?: unknown; windowsInventory?: WindowsInventory; signal?: AbortSignal; deadlineAt?: number } = {}): Promise<
  string | null
> {
  if (process.platform !== 'win32') return null
  const match = WINDOWS_DEVICE_PATH.exec(String(target))
  if (!match) return null
  const selector = match[1] !== undefined ? { diskNumber: Number(match[1]) } : { driveLetter: match[2] }
  const inventory =
    windowsInventory ??
    (await observeWindowsDevices({
      signal,
      timeout: withinDeadline(deadlineAt) ? Math.max(1, (deadlineAt as number) - Date.now()) : 0,
    }))
  const verdict = matchWindowsDevice(selector, inventory)
  return verdict?.identity === 'host-physical-device' ? 'host-physical-device' : null
}

/**
 * 精确 Linux `/dev/*` 目标的灾难身份：由硬件支持的真实块设备（非 /virtual/），
 * 且其宿主机身份已由系统树观察证明。任何未证明的情况都返回 null（无身份）。
 */
export async function observeLinuxBlockIdentity({
  target,
  systemTrees,
  signal,
  consume,
  deadlineAt,
}: {
  target?: unknown
  systemTrees?: unknown
  signal?: AbortSignal
  consume?: () => boolean
  deadlineAt?: number
} = {}): Promise<string | null> {
  if (process.platform !== 'linux' || !Array.isArray(systemTrees) || systemTrees.length === 0) return null
  if (signal?.aborted || !withinDeadline(deadlineAt)) return null
  if (typeof consume === 'function' && consume() !== true) return null
  const info = await metadataProbe(target, { signal })
  if (info.state !== 'known' || !info.stat.isBlockDevice()) return null
  const device = BigInt(info.stat.rdev)
  const major = Number(((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n))
  const minor = Number((device & 0xffn) | ((device >> 12n) & 0xffffff00n))
  const sys = await metadataProbe(`/sys/dev/block/${major}:${minor}`, { signal })
  if (sys.state !== 'known' || sys.path.includes('/virtual/')) return null
  const hardware = await metadataProbe(path.join(sys.path, 'device'), { signal })
  if (hardware.state === 'known') return 'host-physical-device'
  // 分区继承物理父磁盘的硬件身份。
  const partition = await metadataProbe(path.join(sys.path, 'partition'), { signal })
  if (partition.state !== 'known') return null
  const parent = await metadataProbe(path.join(sys.path, '..', 'device'), { signal })
  return parent.state === 'known' ? 'host-physical-device' : null
}
