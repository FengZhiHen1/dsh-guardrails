// Linux 挂载边界适配器的合成 fixture 测试。
//
// 纯解析器与跨越辅助函数直接用合成 mountinfo
// 文本与 Windows 风格路径演练，因此不使用真实挂载、权限或生产路径。
// factory 的 Windows 分支不读取任何 Linux 文件即返回安全。仅 Linux 的
// 失败路径（预算/截止/信号）通过 factory 测试，无需在测试主机上
// 有真实的 /proc 挂载表。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMountInfo, crossingDecision, createMountBoundary, evaluateSnapshotGate, readChunksToEof } from '../dist/src/adapter/mount-boundary.js'

const isLinux = process.platform === 'linux'

// 向纯辅助函数注入 Windows 路径风格，使跨越逻辑可在
// 任意主机上测试，而不依赖主机平台的 path 模块。
const winStyle = {
  sep: '\\',
  normalize(value) {
    // 折叠重复分隔符并去除尾部分隔符（裸盘符根除外）。
    let out = value.replace(/\\+/g, '\\')
    if (out.length > 3 && out.endsWith('\\')) out = out.slice(0, -1)
    return out
  },
}
const posixStyle = {
  sep: '/',
  normalize(value) {
    let out = value.replace(/\/+/g, '/')
    if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
    return out
  },
}

const MOUNTINFO_SAMPLE = [
  '22 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
  '23 22 8:2 / /home rw,relatime - ext4 /dev/sda2 rw',
  '24 22 0:30 / /workspace/proj/bindmount rw,relatime - tmpfs tmpfs rw',
  // 同设备 bind 挂载：与 /home 同为 major:minor 8:2，挂载点不同。
  '25 23 8:2 / /mnt/rebind rw,relatime - ext4 /dev/sda2 rw',
  // 带八进制转义的路径：字面名为 "a b" 的目录。
  '26 22 8:1 / /srv/a\\040b rw,relatime - ext4 /dev/sda1 rw',
].join('\n')

test('parseMountInfo 解析分隔符、mountpoint 字段与 fstype', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  assert.ok(Array.isArray(mounts))
  assert.equal(mounts.length, 4 + 1) // 共 5 行（22,23,24,25,26）
  const byRoot = mounts.find((m) => m.mountPoint === '/')
  assert.deepEqual(byRoot, { id: 22, parentId: 1, majorMinor: '8:1', root: '/', mountPoint: '/', fsType: 'ext4' })
  assert.equal(mounts.find((m) => m.id === 24).fsType, 'tmpfs')
})

test('parseMountInfo 解码 mountpoint 中的八进制转义', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  const escaped = mounts.find((m) => m.id === 26)
  assert.equal(escaped.mountPoint, '/srv/a b')
})

test('parseMountInfo 在空/空白清点时返回 null（无内根）', () => {
  assert.equal(parseMountInfo(''), null)
  assert.equal(parseMountInfo('   \n  \n'), null)
})

test('parseMountInfo 在缺少根 "/" 挂载时返回 null', () => {
  const noRoot = '23 22 8:2 / /home rw,relatime - ext4 /dev/sda2 rw'
  assert.equal(parseMountInfo(noRoot), null)
})

test('parseMountInfo 在非绝对（相对）mountpoint 时返回 null', () => {
  const bad = '22 1 8:1 / home rw,relatime - ext4 /dev/sda1 rw'
  assert.equal(parseMountInfo(bad), null)
})

test('parseMountInfo 在含 NUL 的 mountpoint 时返回 null', () => {
  const bad = '22 1 8:1 / /\\000 rw,relatime - ext4 /dev/sda1 rw'
  assert.equal(parseMountInfo(bad), null)
})

test('parseMountInfo 在非十进制 id 时返回 null', () => {
  const hexId = '0x16 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw'
  assert.equal(parseMountInfo(hexId), null)
  const floatId = '22.5 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw'
  assert.equal(parseMountInfo(floatId), null)
})

test('parseMountInfo 也解码 root 字段', () => {
  const withRoot = '22 1 8:1 /srv/a\\040b / rw,relatime - ext4 /dev/sda1 rw'
  const mounts = parseMountInfo(withRoot)
  assert.ok(Array.isArray(mounts))
  assert.equal(mounts[0].root, '/srv/a b')
})

test('parseMountInfo 在畸形行（缺分隔符）时返回 null', () => {
  const bad = '22 1 8:1 / / rw,relatime ext4 /dev/sda1 rw' // 无 " - " 分隔符
  assert.equal(parseMountInfo(bad), null)
})

test('parseMountInfo 在 mount 字段数量畸形时返回 null', () => {
  const bad = '22 1 8:1 / - ext4 /dev/sda1 rw' // 左侧只有 4 个 token
  assert.equal(parseMountInfo(bad), null)
})

test('parseMountInfo 在畸形八进制转义时返回 null', () => {
  const bad = '22 1 8:1 / /srv/a\\99x rw,relatime - ext4 /dev/sda1 rw' // \99 非八进制
  assert.equal(parseMountInfo(bad), null)
})

test('parseMountInfo 在非法 major:minor 时返回 null', () => {
  const bad = '22 1 abc / / rw,relatime - ext4 /dev/sda1 rw'
  assert.equal(parseMountInfo(bad), null)
})

test('crossingDecision 拒绝删除目标处的挂载点', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  const result = crossingDecision({ target: '/workspace/proj/bindmount', mounts, pathStyle: posixStyle })
  assert.equal(result.safe, false)
  assert.match(result.reason, /at or inside the deletion target/)
})

test('crossingDecision 拒绝删除目标内部的挂载点（同设备 bind）', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  // /mnt/rebind 与 /home 同设备（8:2）；递归删除 /mnt 会移除它。
  const result = crossingDecision({ target: '/mnt', mounts, pathStyle: posixStyle })
  assert.equal(result.safe, false)
  assert.match(result.reason, /at or inside the deletion target/)
})

test('crossingDecision 拒绝通往边界内目标途中的边界跨越', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  // boundary=/workspace，target=/workspace/proj/bindmount/x —— /workspace/proj/bindmount 是挂载点。
  const result = crossingDecision({
    target: '/workspace/proj/bindmount/deep.cfg',
    boundary: '/workspace',
    mounts,
    pathStyle: posixStyle,
  })
  assert.equal(result.safe, false)
  assert.match(result.reason, /crosses a mount boundary/)
})

test('crossingDecision 不拒绝位于其自身卷上 workspace 内的普通文件', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  // /home 是独立卷（8:2）。workspace /home/user/proj 下的某个具体文件
  // 不构成跨越：其内/其上没有挂载点，且从
  // boundary=/home/user（也在 8:2 上，非其自身挂载点）到目标之间不跨越任何挂载点。
  const result = crossingDecision({
    target: '/home/user/proj/src/app.py',
    boundary: '/home/user/proj',
    mounts,
    pathStyle: posixStyle,
  })
  assert.equal(result.safe, true)
})

test('crossingDecision 将边界外的显式路径视为安全（无 workspace 跨越）', () => {
  const mounts = parseMountInfo(MOUNTINFO_SAMPLE)
  const result = crossingDecision({
    target: '/tmp/explicit.txt',
    boundary: '/workspace',
    mounts,
    pathStyle: posixStyle,
  })
  assert.equal(result.safe, true)
})

test('crossingDecision 拒绝含 bind 挂载的 Windows 盘符目标（合成）', () => {
  // 使用反斜杠路径与含盘符根的合成 Windows 主机挂载列表。
  const mounts = [
    { id: 1, parentId: 0, majorMinor: '0:1', mountPoint: 'C:\\', fsType: 'ntfs' },
    { id: 2, parentId: 1, majorMinor: '0:1', mountPoint: 'C:\\work\\bind', fsType: 'ntfs' }, // 同设备 bind
  ]
  const result = crossingDecision({ target: 'C:\\work', mounts, pathStyle: winStyle })
  assert.equal(result.safe, false)
  assert.match(result.reason, /at or inside the deletion target/)
})

test('crossingDecision 放行无跨越的普通 Windows 文件（合成）', () => {
  const mounts = [
    { id: 1, parentId: 0, majorMinor: '0:1', mountPoint: 'C:\\', fsType: 'ntfs' },
    { id: 2, parentId: 1, majorMinor: '0:2', mountPoint: 'D:\\', fsType: 'ntfs' },
  ]
  const result = crossingDecision({ target: 'C:\\work\\src\\a.js', boundary: 'C:\\work', mounts, pathStyle: winStyle })
  assert.equal(result.safe, true)
})

test('crossingDecision 在挂载清点不可用（null/非数组）时拒绝', () => {
  assert.equal(crossingDecision({ target: '/x', mounts: null }).safe, false)
  assert.equal(crossingDecision({ target: '/x', mounts: [] }).safe, true) // 空是有效清点
})

test('crossingDecision 拒绝空目标', () => {
  assert.equal(crossingDecision({ target: '', mounts: [] }).safe, false)
})

test('factory 在 Windows 上不读取 Linux 文件即安全', { skip: isLinux }, async () => {
  const boundary = createMountBoundary({})
  const result = await boundary.check('C:\\anything\\at\\all', 'C:\\work')
  assert.deepEqual(result, { safe: true })
})

// IO 前门禁是纯的且与主机无关：预算、截止与取消必须
// 在任何平台上、任何 mountinfo 读取之前各自拒绝快照。
test('evaluateSnapshotGate 在共享预算耗尽时拒绝', () => {
  const gate = evaluateSnapshotGate({ consume: () => false })
  assert.equal(gate.ok, false)
  assert.match(gate.reason, /budget/)
})

test('evaluateSnapshotGate 暴露 consume 抛出的编程错误（而非预算拒绝）', () => {
  // 抛出异常的预算函数是编程错误，必须暴露，不得被掩盖为
  // 预算耗尽。evaluateSnapshotGate 直接调用 consume()，因此此处抛出。
  assert.throws(() => evaluateSnapshotGate({ consume: () => { throw new Error('boom') } }), /boom/)
})

test('evaluateSnapshotGate 在预算可用时通过', () => {
  assert.deepEqual(evaluateSnapshotGate({ consume: () => true }), { ok: true })
})

test('evaluateSnapshotGate 在截止已过时拒绝', () => {
  const gate = evaluateSnapshotGate({ deadlineAt: Date.now() - 1000, consume: () => true })
  assert.equal(gate.ok, false)
  assert.match(gate.reason, /deadline/)
})

test('evaluateSnapshotGate 在截止在未来时通过', () => {
  assert.deepEqual(evaluateSnapshotGate({ deadlineAt: Date.now() + 60000, consume: () => true }), { ok: true })
})

test('evaluateSnapshotGate 在信号已中止时拒绝', () => {
  const controller = new AbortController()
  controller.abort()
  const gate = evaluateSnapshotGate({ signal: controller.signal, consume: () => true })
  assert.equal(gate.ok, false)
  assert.match(gate.reason, /cancelled/)
})

// ---- readChunksToEof：有界循环读到 EOF 的完整性（与主机无关） ----

// 一个伪造 reader，按指定分块大小产出整个正文（模拟
// 在任意边界结束的短读，包括恰好在行边界），随后返回 0。
function chunkedReader(fullBody, sizes) {
  const buf = Buffer.from(fullBody, 'utf8')
  let cursor = 0
  let call = 0
  return async (_buffer, _length, position) => {
    assert.equal(position, cursor, 'reader 在顺序偏移处被读取')
    const size = sizes[call % sizes.length]
    call += 1
    const end = Math.min(cursor + size, buf.length)
    const slice = buf.subarray(cursor, end)
    slice.copy(_buffer, 0)
    cursor = end
    return { bytesRead: slice.length }
  }
}

const TWO_LINE = '22 1 8:1 / / rw - ext4 /dev/a rw\n23 1 8:2 / /home rw - ext4 /dev/b rw\n'

test('readChunksToEof 跨在行边界分块的短读重组', async () => {
  // 恰好在第一个换行处分块，使单次读取实现会丢掉其余部分。
  const firstLineLen = '22 1 8:1 / / rw - ext4 /dev/a rw\n'.length
  const body = await readChunksToEof({ read: chunkedReader(TWO_LINE, [firstLineLen, 7]) })
  assert.equal(body, TWO_LINE)
})

test('readChunksToEof 在 EOF（0 字节）处停止', async () => {
  const body = await readChunksToEof({ read: chunkedReader('abc', [2]) })
  assert.equal(body, 'abc')
})

test('readChunksToEof 在正文超过 maxBytes 时返回 null', async () => {
  const body = await readChunksToEof({ read: chunkedReader('0123456789', [4]), maxBytes: 6 })
  assert.equal(body, null)
})

test('readChunksToEof 在流中途预算耗尽时返回 null', async () => {
  let calls = 0
  const body = await readChunksToEof({
    read: chunkedReader(TWO_LINE, [5]),
    consume: () => { calls += 1; return calls <= 2 }, // 允许前两次读取，之后拒绝
  })
  assert.equal(body, null)
})

test('readChunksToEof 在流中途截止过期时返回 null', async () => {
  const start = Date.now()
  let reads = 0
  const body = await readChunksToEof({
    read: async (buffer) => {
      reads += 1
      if (reads > 1) await new Promise((r) => setTimeout(r, 20))
      const slice = Buffer.from('xxxxx')
      slice.copy(buffer, 0)
      return { bytesRead: slice.length }
    },
    deadlineAt: start + 10,
    consume: () => true,
  })
  assert.equal(body, null)
})

test('readChunksToEof 暴露 consume 抛出的编程错误', async () => {
  await assert.rejects(
    () => readChunksToEof({ read: chunkedReader('abc', [1]), consume: () => { throw new Error('boom') } }),
    /boom/,
  )
})

test('readChunksToEof 在读取前信号中止时返回 null', async () => {
  const controller = new AbortController()
  controller.abort()
  const body = await readChunksToEof({ read: chunkedReader('abc', [1]), signal: controller.signal })
  assert.equal(body, null)
})

test('factory 快照每计划取一次，并在各次检查间复用', { skip: !isLinux }, async () => {
  // 共享预算在有界快照的每次 read() 之前扣费（见
  // readChunksToEof），因此首次检查消耗门禁加一次或多次分块读取。
  // 被测不变量是：第二次检查复用缓存的快照，因而
  // 不再消耗预算。
  let consumed = 0
  const boundary = createMountBoundary({ consume: () => { consumed += 1; return true } })
  await boundary.check('/definitely/not/a/mount', '/definitely/not')
  const afterFirstCheck = consumed
  assert.ok(afterFirstCheck >= 1, '首次挂载快照必须扣减共享预算')
  await boundary.check('/another/place', '/another')
  assert.equal(consumed, afterFirstCheck, '缓存快照不得再次扣减预算')
})

test('factory 将真实挂载表读到 EOF 并给出已判定（安全或拒绝）结果', { skip: !isLinux }, async () => {
  // 针对真实 /proc/self/mountinfo 演练有界循环读到 EOF（该文件
  // 行数很多，因此在行边界结束的单次短读会被
  // 挂载计数/根要求捕获）。判定要么安全，要么是带原因的拒绝。
  const boundary = createMountBoundary({ consume: () => true })
  const result = await boundary.check('/proc', '/proc')
  assert.equal(typeof result.safe, 'boolean')
  if (result.safe === false) assert.equal(typeof result.reason, 'string')
})

test('factory 在缓存快照上复查截止，一旦过期即拒绝', { skip: !isLinux }, async () => {
  // 以远未来截止创建，使首次快照成功并被缓存，随后
  // 验证在生效截止过后后续检查被拒绝。我们通过一个
  // 临近截止的新边界改写共享截止持有者来重建门禁。
  let now = Date.now()
  const boundary = createMountBoundary({ consume: () => true, deadlineAt: now + 50 })
  // 首次检查：在截止内。
  const first = await boundary.check('/proc', '/proc')
  assert.equal(typeof first.safe, 'boolean')
  // 等待超过截止后再检查；缓存的快照绝不可给出安全。
  await new Promise((resolve) => setTimeout(resolve, 80))
  const second = await boundary.check('/proc', '/proc')
  assert.equal(second.safe, false)
  assert.match(second.reason, /deadline/)
})
