// mount-boundary — 递归删除的 Linux 挂载边界穿越检查。
//
// 目的：计划的 st_dev 遍历守卫会漏掉同设备 bind mount（bind mount 呈现与其源相同的设备号，
// 但仍是独立的文件系统视图）。本适配器每个计划只读取一次 /proc/self/mountinfo（有界快照），
// 并回答删除 `absoluteTarget` 是否可能穿越或移除挂载点：
//   - 位于删除目标之内或就是删除目标的挂载点（包括同设备 bind mount）
//   - 在可信 `boundary` 与边界内目标之间穿越的挂载点
//
// 边界规则（契约 §9）：不要仅仅因为某个祖先卷是单独挂载就拒绝一个显式的普通宿主机路径
// （例如 /home 是独立卷并不禁止删除工作区内某个具体文件）。只有目标处/目标内确有挂载点，
// 或在从 `boundary` 到目标的途中穿越了挂载边界，才算穿越。
//
// 失败立场：在 Linux 上，不可用/不可读/格式不良的挂载盘存是 UNKNOWN，因而视为不安全（拒绝）。
// Windows 保持既有的元数据/junction 行为，并在不接触任何 Linux 专有文件的情况下返回安全。

import fs from 'node:fs/promises'

/** 一条解析后的 /proc/self/mountinfo 记录。 */
export interface MountRecord {
  id: number
  parentId: number
  majorMinor: string
  root: string
  mountPoint: string
  fsType: string
}

/** 安全/不安全的穿越判定。 */
export interface CrossingResult {
  safe: boolean
  reason?: string
}

/** 预 IO 门禁结果。 */
export type GateResult = { ok: true } | { ok: false; reason: string }

/** 缓存的挂载快照（成功或证明失败）。 */
type SnapshotResult = { ok: true; mounts: MountRecord[] } | { ok: false; reason: string }

/** 供 readChunksToEof 使用的注入流读取器。 */
interface ReadChunksOptions {
  read: (buffer: Buffer, length: number, position: number) => Promise<{ bytesRead: number }>
  consume?: () => boolean
  deadlineAt?: number
  signal?: AbortSignal
  maxBytes?: number
}

// 限制读取：/proc/self/mountinfo 很小；拒绝信任过大的正文。
const MAX_MOUNTINFO_BYTES = 1 << 20 // 1 MiB
const MOUNTINFO_PATH = '/proc/self/mountinfo'
// mountinfo 中固定字段与可选字段之间的分隔符。
const SEPARATOR = ' - '

/**
 * 解码内核在 mountinfo 路径字段内使用的八进制转义：
 * \040 空格、\011 制表符、\012 换行、\134 反斜杠，以及一般的任意 \NNN。
 * 转义格式不良时返回 null，使调用方可把该记录视为 unknown。
 * @param {string} field
 * @returns {string | null}
 */
function decodeOctalEscapes(field: unknown): string | null {
  if (typeof field !== 'string') return null
  let out = ''
  for (let index = 0; index < field.length; index += 1) {
    const char = field[index]
    if (char !== '\\') {
      out += char
      continue
    }
    const oct = field.slice(index + 1, index + 4)
    if (!/^[0-7]{3}$/.test(oct)) return null
    const code = Number.parseInt(oct, 8)
    if (code === 0 || code > 0xff) return null
    out += String.fromCharCode(code)
    index += 3
  }
  return out
}

/**
 * 将 /proc/self/mountinfo 文本解析为挂载记录列表。
 * 每行格式为：id parent major:minor root mountpoint options... - fstype source superopts
 * ` - ` 分隔符之前的字段是位置性的；`root` 是索引 3 的字段（同样经过八进制转义），
 * mountpoint 是索引 4 的字段。
 *
 * 严格性（一条被静默丢弃或错误接受的行都可能掩盖一次穿越）：
 *   - 空/仅空白盘存 => null（unknown；真实 Linux 挂载表至少有一个内核根 `/` 挂载）。
 *   - 任何格式不良的行、无效的数字 id/parent、非绝对或含 NUL 的挂载点
 *     => 整个盘存为 null（unknown）。
 *   - `id`/`parentId` 必须是非负安全整数；`major:minor` 必须是数字。
 *   - `root` 与 `mountpoint` 都经过八进制解码。
 * @param {string} text
 * @returns {Array<{id:number,parentId:number,majorMinor:string,root:string,mountPoint:string,fsType:string}> | null}
 */
export function parseMountInfo(text: unknown): MountRecord[] | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  const mounts = []
  let sawRoot = false
  const lines = text.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trimEnd()
    if (line === '') continue
    const sepIndex = line.indexOf(SEPARATOR)
    if (sepIndex < 0) return null
    const left = line.slice(0, sepIndex).split(' ')
    const right = line.slice(sepIndex + SEPARATOR.length).split(' ')
    // left：id parent major:minor root mountpoint [options...]（≥ 6 个 token）
    if (left.length < 6) return null
    // right：fstype source superopts（≥ 3 个 token）
    if (right.length < 3) return null
    // 十进制、非负、安全整数 id。Number() 会接受 ''、'0x1'、'1e3'、' 1'
    // 等；这里要求纯十进制字符串与安全整数范围。
    if (!/^\d+$/.test(left[0]) || !/^\d+$/.test(left[1])) return null
    const id = Number(left[0])
    const parentId = Number(left[1])
    if (!Number.isSafeInteger(id) || !Number.isSafeInteger(parentId)) return null
    const majorMinor = left[2]
    if (!/^\d+:\d+$/.test(majorMinor)) return null
    const root = decodeOctalEscapes(left[3])
    if (root === null || !root.startsWith('/')) return null
    const mountPoint = decodeOctalEscapes(left[4])
    if (mountPoint === null) return null
    // 挂载点是绝对路径；拒绝相对的/空的以及解码器放过的任何 NUL（防御性——decode 已拒绝 \000）。
    if (mountPoint === '' || mountPoint[0] !== '/' || mountPoint.includes('\u0000')) return null
    if (mountPoint === '/') sawRoot = true
    mounts.push({ id, parentId, majorMinor, root, mountPoint, fsType: right[0] })
  }
  // 内核始终会呈现至少根挂载；没有任何 `/` 挂载的盘存是不完整/unknown，而不是可信的“无挂载”。
  if (!Array.isArray(mounts) || mounts.length === 0 || !sawRoot) return null
  return mounts
}

/**
 * 纯穿越辅助函数（导出供合成的 Windows 宿主测试使用；不做平台 IO）。
 *
 * @param {Object} input
 * @param {string} input.target   绝对删除目标
 * @param {string} [input.boundary] 可信的绝对工作区边界（可选）
 * @param {Array<{mountPoint:string}>} input.mounts  解析后的挂载记录
 * @param {{sep?:string, normalize?:(p:string)=>string}} [input.pathStyle]
 * @returns {{safe:boolean, reason?:string}}
 */
export function crossingDecision({
  target,
  boundary,
  mounts,
  pathStyle,
}: {
  target: unknown
  boundary?: unknown
  mounts: unknown
  pathStyle?: { sep?: string; normalize?: (p: string) => string }
}): CrossingResult {
  const sep = pathStyle?.sep ?? '/'
  const normalize = pathStyle?.normalize ?? ((value: string): string => value)
  if (typeof target !== 'string' || target === '') return { safe: false, reason: 'mount-boundary: empty target' }
  if (!Array.isArray(mounts)) return { safe: false, reason: 'mount-boundary: mount inventory unavailable' }

  const absTarget = normalize(target)
  // 使用所供样式以路径分隔符拼接/归一化挂载点。
  const join = (base: string, child: string): string =>
    normalize(base === sep ? `${sep}${child}` : `${base}${sep}${child}`)
  const isInside = (parent: string, child: string): boolean => {
    if (child === parent) return true
    const prefix = parent === sep ? sep : `${parent}${sep}`
    return child.startsWith(prefix)
  }

  for (const mount of mounts) {
    if (!mount || typeof mount.mountPoint !== 'string')
      return { safe: false, reason: 'mount-boundary: malformed mount record' }
    const mountPoint = normalize(mount.mountPoint)
    // 位于删除目标处或内部的挂载点会被递归删除移除——这包括同设备 bind mount
    // （st_dev 遍历会漏掉它们）。
    if (isInside(absTarget, mountPoint)) {
      return {
        safe: false,
        reason: `mount-boundary: a mountpoint (${mount.mountPoint}, ${mount.fsType ?? 'unknown'}) is at or inside the deletion target; a recursive delete would remove or cross it. Delete each mount separately with explicit literal paths.`,
      }
    }
  }

  // 在可信边界与边界内目标之间穿越：遍历目标在边界以下的每个祖先段；
  // 若其中任一段本身就是挂载点，则只有穿越该挂载才能到达目标。边界之外的目标在此
  // 不属于计划的工作区关切（它在上游不会获得豁免）——不要为它虚构一次穿越，
  // 也绝不因为存在某个祖先卷就拒绝。
  if (typeof boundary === 'string' && boundary !== '') {
    const absBoundary = normalize(boundary)
    if (!isInside(absBoundary, absTarget)) {
      // 显式指明的边界外路径：不是工作区穿越。
      return { safe: true }
    }
    const mountPoints = new Set(mounts.map((m) => normalize(m.mountPoint)))
    // 严格位于边界（不含）与目标（含）之间的祖先段。
    const relative = absTarget.slice(absBoundary === sep ? sep.length : absBoundary.length + sep.length)
    const segments = relative.split(sep).filter((part: string) => part !== '' && part !== '.')
    let current = absBoundary
    for (const segment of segments) {
      current = join(current, segment)
      if (current === absTarget) break // 目标自身的挂载点已在上面处理
      if (mountPoints.has(current)) {
        return {
          safe: false,
          reason: `mount-boundary: the path crosses a mount boundary at ${current} between the workspace boundary and the deletion target; the recursive set cannot be proven. Address each mount with explicit literal paths.`,
        }
      }
    }
  }

  return { safe: true }
}

/**
 * 挂载快照的预 IO 门禁：在任何文件系统读取之前检查共享预算、绝对截止时间与已中止的 signal。
 * 导出（纯函数，无 IO），使失败立场可在任何宿主机上测试。返回 {ok:true} 继续，或 {ok:false, reason}。
 * @param {{consume?:() => boolean, deadlineAt?:number, signal?:AbortSignal}} [options]
 * @returns {{ok:true} | {ok:false, reason:string}}
 */
export function evaluateSnapshotGate({
  consume,
  deadlineAt,
  signal,
}: { consume?: () => boolean; deadlineAt?: number; signal?: AbortSignal } = {}): GateResult {
  if (typeof consume === 'function') {
    // 抛出异常的预算函数是编程错误，而非预算耗尽：它必须暴露（unknown 语义），
    // 而不是被静默转换为拒绝，使有问题的调用方可见而非被掩盖。合法的“无预算”是 `false`。
    const ok = consume()
    if (ok !== true)
      return { ok: false, reason: 'mount-boundary: shared observation budget exhausted; mount inventory unavailable' }
  }
  if (Number.isFinite(deadlineAt) && Date.now() > (deadlineAt as number)) {
    return { ok: false, reason: 'mount-boundary: deadline exceeded before mount inventory read' }
  }
  if (signal?.aborted) return { ok: false, reason: 'mount-boundary: cancelled before mount inventory read' }
  return { ok: true }
}

/**
 * 有界读取 /proc/self/mountinfo。返回解析后的挂载；当正文不可用、过大或格式不良时返回 null
 * （调用方将其视为 unknown/拒绝）。
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array | null>}
 */
/**
 * 通过注入读取器把流读到 EOF，带逐次迭代边界。单次 read() 不保证到达 EOF：一次短读可能
 * 恰好结束在行边界，静默遗漏后续数据。因此循环直到 read() 报告 0 字节（EOF）或累积正文超过
 * maxBytes。在每次读取之前，重新检查共享预算（consume）、绝对截止时间与 signal。返回累积的
 * UTF-8 字符串；在 EOF 超限 / 取消 / 预算耗尽 / 截止时间到达时返回 null。
 *
 * 导出（在注入读取器之上保持纯函数），使读取完整性与失败边界无需真实 procfs 句柄即可在任何
 * 宿主机上测试。
 * @param {Object} options
 * @param {(buffer:Buffer, length:number, position:number) => Promise<{bytesRead:number}>} options.read
 * @param {() => boolean} [options.consume]
 * @param {number} [options.deadlineAt]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxBytes]
 * @returns {Promise<string | null>}
 */
export async function readChunksToEof({
  read,
  consume,
  deadlineAt,
  signal,
  maxBytes = MAX_MOUNTINFO_BYTES,
}: ReadChunksOptions): Promise<string | null> {
  if (signal?.aborted) return null
  const chunks: Buffer[] = []
  let total = 0
  let position = 0
  const chunk = Buffer.alloc(64 * 1024)
  for (;;) {
    // 注意：抛出异常的 consume 是编程错误，此处不会捕获——它会向上暴露。
    if (typeof consume === 'function' && consume() !== true) return null
    if (Number.isFinite(deadlineAt) && Date.now() > (deadlineAt as number)) return null
    if (signal?.aborted) return null
    const { bytesRead } = await read(chunk, chunk.length, position)
    if (bytesRead === 0) break // EOF
    total += bytesRead
    if (total > maxBytes) return null // 过大：拒绝信任
    chunks.push(Buffer.from(chunk.subarray(0, bytesRead)))
    position += bytesRead
  }
  if (signal?.aborted) return null
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * 有界读取 /proc/self/mountinfo 到 EOF 并解析。返回挂载；当不可用、过大、被取消或格式不良时
 * 返回 null（调用方把 null 视为拒绝）。
 * @param {{consume?:() => boolean, deadlineAt?:number, signal?:AbortSignal}} [options]
 * @returns {Promise<Array | null>}
 */
async function readMountInfo({
  consume,
  deadlineAt,
  signal,
}: { consume?: () => boolean; deadlineAt?: number; signal?: AbortSignal } = {}): Promise<MountRecord[] | null> {
  if (signal?.aborted) return null
  let handle
  try {
    handle = await fs.open(MOUNTINFO_PATH, 'r')
  } catch {
    return null // 无 procfs / 权限：unknown
  }
  try {
    const body = await readChunksToEof({
      read: (buffer, length, position) => handle.read(buffer, 0, length, position),
      consume,
      deadlineAt,
      signal,
      maxBytes: MAX_MOUNTINFO_BYTES,
    })
    if (body === null) return null
    return parseMountInfo(body)
  } catch {
    return null
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch (error) {
        // 仅容忍已关闭的句柄；任何其他关闭错误都是真实的。
        // eslint-disable-next-line no-unsafe-finally
        if ((error as { code?: unknown })?.code !== 'EBADF') throw error
      }
    }
  }
}

/**
 * 创建一个在 Linux 上每个计划有界只取一次快照的挂载边界检查器。
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.deadlineAt] 绝对 Date.now() 截止时间
 * @param {() => boolean} [options.consume] 共享盘存预算；在 IO 之前调用
 * @returns {{ check: (absoluteTarget: string, boundary?: string) => Promise<{safe:boolean, reason?:string}> }}
 */
export function createMountBoundary({
  signal,
  deadlineAt,
  consume,
}: { signal?: AbortSignal; deadlineAt?: number; consume?: () => boolean } = {}) {
  // Windows（及任何非 Linux 宿主机）：保持既有的元数据/junction 行为；绝不读取
  // Linux 专有文件。此处无需证明任何东西。
  if (process.platform !== 'linux') {
    return {
      async check() {
        return { safe: true }
      },
    }
  }

  let snapshotPromise: Promise<SnapshotResult> | null = null

  async function snapshot(): Promise<SnapshotResult> {
    if (snapshotPromise) return snapshotPromise
    snapshotPromise = (async () => {
      // 在任何 IO 之前遵守共享预算 / 截止时间 / 取消；耗尽的预算或过期的截止时间
      // 无法被证明为安全。
      const gate = evaluateSnapshotGate({ consume, deadlineAt, signal })
      if (!gate.ok) return gate
      const mounts = await readMountInfo({ consume, deadlineAt, signal })
      if (signal?.aborted) return { ok: false, reason: 'mount-boundary: cancelled during mount inventory read' }
      if (!Array.isArray(mounts))
        return { ok: false, reason: 'mount-boundary: mount inventory unavailable or malformed' }
      return { ok: true, mounts }
    })()
    return snapshotPromise
  }

  return {
    async check(absoluteTarget: string, boundary?: string): Promise<CrossingResult> {
      // 在每次检查时（即使挂载快照已缓存）都重新检查当前截止时间与取消：
      // 计划截止时间已过或调用已中止之后，过期快照绝不能产生 `safe`。预算只在
      // 首次（真实读取）快照时消耗；后续检查不得再次扣费。
      if (signal?.aborted) return { safe: false, reason: 'mount-boundary: cancelled before mount-boundary check' }
      if (Number.isFinite(deadlineAt) && Date.now() > (deadlineAt as number)) {
        return { safe: false, reason: 'mount-boundary: deadline exceeded before mount-boundary check' }
      }
      const snap = await snapshot()
      if (!snap.ok) return { safe: false, reason: snap.reason }
      // 在等待（可能已缓存的）快照之后也重新检查。
      if (signal?.aborted) return { safe: false, reason: 'mount-boundary: cancelled during mount-boundary check' }
      if (Number.isFinite(deadlineAt) && Date.now() > (deadlineAt as number)) {
        return { safe: false, reason: 'mount-boundary: deadline exceeded during mount-boundary check' }
      }
      return crossingDecision({ target: absoluteTarget, boundary, mounts: snap.mounts })
    },
  }
}
