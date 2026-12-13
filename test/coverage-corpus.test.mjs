// coverage-corpus — 针对当前执行分析的表驱动基线。
//
// ./fixtures/coverage-corpus/operations.json 中的每个用例把合成命令
// 文本或参数向量输入真实分析器（createExecutionAnalyzer），并
// 针对记录的事实签名、覆盖状态、缺口、候选以及
// 纯判定层级做断言。此处不执行任何命令；输入仅为数据。
//
// 本套件有意记录现有行为。它绝不修改 src/ 规则或
// 默认覆盖；某用例失败意味着实现已变化，而不是
// 应把期望「修」成匹配新意图。

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { createExecutionAnalyzer } from '../dist/src/adapter/analysis/index.js'
import { decide } from '../dist/src/core/decision.js'

const CORPUS_URL = new URL('./fixtures/coverage-corpus/operations.json', import.meta.url)
const DOMAINS = ['filesystem', 'git', 'system-infra', 'network-remote', 'cloud-db', 'containers']
const DEFAULT_CONTEXT = { domain: 'host', platform: 'linux', cwd: '/fixture' }
/** The evidence layer delivers an inventory for deletion calls; the corpus declares it. */
const EMPTY_INVENTORY = { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }

const corpus = JSON.parse(await readFile(CORPUS_URL, 'utf8'))
const analyzer = createExecutionAnalyzer()
test.after(() => analyzer.dispose())

/** Resolve one case into a root analysis unit (inline text or direct argv). */
function unitOf(entry) {
  const context = entry.context ?? DEFAULT_CONTEXT
  if (entry.mode === 'argv') {
    return { source: { kind: 'argv', executable: entry.executable, args: entry.args }, language: 'unknown', context, origin: { entry: 'coverage-corpus' } }
  }
  return { source: { kind: 'inline', text: entry.text }, language: entry.language ?? 'bash', context, origin: { entry: 'coverage-corpus' } }
}

/**
 * 稳定投影：只保留与安全语义相关、且不绑定实现细节的字段。
 * 除操作事实（action/target/recursive/preview/details）外，额外固定
 * **执行域**（`context.domain`）、**平台**（`context.platform`）、
 * **条件**（`condition`）与**来源**（`origin.entry`）。刻意排除 `cwd`、
 * `origin.commandIndex`、`origin.commandName`、`parentUnitId` 等实现细节。
 */
function projectOperations(operations) {
  return operations.map((operation) => ({
    action: operation.action,
    target: operation.target,
    recursive: operation.recursive,
    preview: operation.preview,
    ...(operation.details ? { details: operation.details } : {}),
    domain: operation.context?.domain,
    platform: operation.context?.platform,
    condition: operation.condition,
    originEntry: operation.origin?.entry,
  }))
}

/**
 * 人工核对的预期投影。执行域/平台/条件/来源按稳定规则推导，而非录制当前输出：
 * - 执行域：操作若声明了 `context`（跨域子单元，如 ssh/wsl/container 载荷）以之为准；
 *   否则继承用例声明的输入 `context.domain`（缺省 host）。
 * - 平台：同上规则；跨域子单元显式声明的平台优先（container 域无平台）。
 * - 条件：缺省 `certain`（顶层命令与其在 `certain` 父单元下的子单元都无条件执行）。
 * - 来源：语料统一经 `coverage-corpus` 入口注入，故 `origin.entry` 恒为该值。
 */
function expectedOperations(entry) {
  return entry.expect.operations.map((operation) => {
    const override = operation.context
    const domain = override ? override.domain : (entry.context?.domain ?? 'host')
    const platform = override ? override.platform : (entry.context?.platform ?? 'linux')
    const condition = operation.condition ?? 'certain'
    return {
      action: operation.action,
      target: operation.target,
      recursive: operation.recursive,
      preview: operation.preview,
      ...(operation.details ? { details: operation.details } : {}),
      domain,
      platform,
      condition,
      originEntry: 'coverage-corpus',
    }
  })
}

function projectCandidates(candidates) {
  return candidates.map((candidate) => ({
    kind: candidate.kind,
    ...(candidate.reason ? { reason: candidate.reason } : {}),
    ...(candidate.knownScope && candidate.knownScope.length ? { knownScope: candidate.knownScope } : {}),
  }))
}

async function evaluate(entry) {
  const analysis = await analyzer.analyze(unitOf(entry))
  const decision = decide(
    {
      analysisStatus: analysis.status,
      operations: analysis.operations,
      candidates: analysis.candidates,
      gaps: analysis.gaps,
      identities: entry.identities ?? [],
      inventory: entry.inventory ?? EMPTY_INVENTORY,
      protectedHits: entry.protectedHits ?? [],
      exemptions: [],
      issues: [],
    },
    {},
  )
  return { analysis, decision }
}

function gapKinds(analysis) {
  return [...new Set(analysis.gaps.map((gap) => gap.kind))].sort()
}

async function assertCase(entry) {
  const { analysis, decision } = await evaluate(entry)
  assert.equal(analysis.status, entry.expect.status, `${entry.id}: 状态`)
  // 逐操作断言稳定投影（事实 + 执行域/平台/条件/来源），期望由人工核对推导，非录制输出。
  assert.deepEqual(projectOperations(analysis.operations), expectedOperations(entry), `${entry.id}: 操作投影`)
  assert.deepEqual(projectCandidates(analysis.candidates), entry.expect.candidates, `${entry.id}: 候选`)
  assert.deepEqual(gapKinds(analysis), entry.expect.gaps, `${entry.id}: 缺口`)
  // 每个用例的最终裁决必为合法风险档位（allow/confirm/deny），不因未列期望而漏检。
  assert.ok(['allow', 'confirm', 'deny'].includes(decision.kind), `${entry.id}: 判定档位合法（${decision.kind}）`)
  if (entry.expect.decision) {
    assert.equal(decision.kind, entry.expect.decision.kind, `${entry.id}: decision.kind`)
    assert.equal(decision.ruleId ?? undefined, entry.expect.decision.ruleId ?? undefined, `${entry.id}: decision.ruleId`)
  }
}

test('覆盖语料格式良好，并涵盖所需领域', () => {
  assert.ok(Array.isArray(corpus), '语料必须是数组')
  assert.ok(corpus.length >= 90, `期望规模可观的语料，实际得到 ${corpus.length}`)
  const ids = corpus.map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length, '用例 id 必须唯一')

  const counts = Object.fromEntries(DOMAINS.map((domain) => [domain, 0]))
  for (const entry of corpus) {
    assert.ok(DOMAINS.includes(entry.domain), `${entry.id}: 未知领域 ${entry.domain}`)
    counts[entry.domain] += 1
    assert.ok(entry.mode === 'inline' || entry.mode === 'argv', `${entry.id}: 非法模式`)
    if (entry.mode === 'argv') assert.equal(typeof entry.executable, 'string', `${entry.id}: argv 需要可执行文件`)
    else assert.equal(typeof entry.text, 'string', `${entry.id}: inline 需要文本`)
    assert.equal(typeof entry.evidence, 'string', `${entry.id}: 需要证据说明`)
    assert.ok(entry.expect && typeof entry.expect.status === 'string', `${entry.id}: 需要 expect.status`)
    for (const operation of entry.expect.operations) {
      assert.ok(typeof operation.action === 'string', `${entry.id}: 操作 action`)
      assert.ok(operation.target && typeof operation.target.kind === 'string', `${entry.id}: 操作 target.kind`)
    }
    for (const candidate of entry.expect.candidates) assert.ok(typeof candidate.kind === 'string', `${entry.id}: 候选 kind`)
  }
  for (const domain of DOMAINS) assert.ok(counts[domain] > 0, `领域 ${domain} 必须有用例`)
  // 形态覆盖：正例、负例、完整与部分分析均已具备。
  assert.ok(corpus.some((entry) => entry.expect.operations.length > 0), '需要正例')
  assert.ok(corpus.some((entry) => entry.expect.operations.length === 0), '需要无命中用例')
  assert.ok(corpus.some((entry) => entry.expect.status === 'partial'), '需要部分覆盖用例')
  assert.ok(corpus.some((entry) => entry.expect.status === 'complete'), '需要完整覆盖用例')
})

for (const domain of DOMAINS) {
  test(`覆盖语料：${domain}`, async (t) => {
    const entries = corpus.filter((entry) => entry.domain === domain)
    t.diagnostic(`${domain}: ${entries.length} cases`)
    for (const entry of entries) await assertCase(entry)
  })
}

// 逐用例的执行域/平台/条件/来源已在 assertCase 的稳定投影中断言（人工核对推导）。
// 本块补充两项全局约束：
//   1) 「无最终裁决期望」用例的适用边界——明确唯一用例及其原因，不把它当作放行/确认/拒绝证据；
//   2) 同一目标跨执行域对照——同一删除目标在 host 与 ssh/wsl/container 下的事实差异，
//      由语料中的 x-rm-cross-* 用例锁定，这里校验其差异方向。
// 说明：本语料全部为**合成输入 + 合成证据 fixture**（空盘存/身份/保护命中），是判定层
// 的行为锁，**不是真实取证验证**；真实文件系统/Git/设备取证由 target-* 与真实运行测试负责。
test('覆盖语料：无最终裁决用例的边界，以及同一目标跨执行域的事实差异', async () => {
  // 唯一「无最终裁决期望」用例：fs-ps-clear-disk（Clear-Disk）产出 write-content 设备写入事实
  // （details.deviceMutation 携带磁盘号选择器），但最终档位取决于**证据层设备身份探测**——
  // 此处不注入身份，故不锚定 allow/confirm/deny。它的价值是锁定「设备清除命令被识别为设备写入」，
  // 而非某个裁决；因此只锁定事实与状态，不伪造裁决。
  // 注：该用例在部分 Linux CI 上曾出现分析 fault（预期 complete）——属解析器故障/预算稳定性
  // 问题（与 #4 联合排查），**不得通过改期望为 fault 或重跑转绿来掩盖**。
  const withoutDecision = corpus.filter((entry) => !entry.expect.decision).map((entry) => entry.id)
  assert.deepEqual(withoutDecision, ['fs-ps-clear-disk'], '唯一的无裁决用例应是 fs-ps-clear-disk')

  // 同一目标跨执行域：语料 x-rm-cross-* 已逐案锁定；此处校验差异方向一致——
  // 宿主机域解析出具体可枚举目标，非宿主机域（ssh/wsl/container）保守为 unknown。
  const crossIds = ['x-rm-cross-host', 'x-rm-cross-ssh', 'x-rm-cross-wsl', 'x-rm-cross-container']
  const byId = new Map(corpus.map((entry) => [entry.id, entry]))
  for (const id of crossIds) assert.ok(byId.has(id), `缺少跨域用例 ${id}`)
  const hostOp = byId.get('x-rm-cross-host').expect.operations[0]
  assert.notEqual(hostOp.target.kind, 'unknown', '宿主机域应解析出具体目标（subtree）')
  for (const id of ['x-rm-cross-ssh', 'x-rm-cross-wsl', 'x-rm-cross-container']) {
    const op = byId.get(id).expect.operations[0]
    assert.equal(op.target.kind, 'unknown', `${id}: 非宿主机域目标应保守为 unknown`)
    assert.equal(op.target.reason, 'non-host-domain', `${id}: 非宿主机域原因`)
    // 操作语义（action/recursive/preview）与宿主机域一致——命令语义不随域变化。
    assert.deepEqual(
      { action: op.action, recursive: op.recursive, preview: op.preview },
      { action: hostOp.action, recursive: hostOp.recursive, preview: hostOp.preview },
      `${id}: 与 host 操作语义应一致`,
    )
  }
})

// 平台不变性——同一命令在 linux/win32 下解析出的操作语义（action/recursive/preview）一致；
// 平台差异只作用于取证层（文件系统/挂载/设备身份），不改变命令语义。
test('覆盖语料：同一命令跨平台操作语义一致', async () => {
  const text = 'rm -rf /tmp/fixture-target'
  const shapes = []
  for (const platform of ['linux', 'win32']) {
    const analysis = await analyzer.analyze({
      source: { kind: 'inline', text },
      language: 'bash',
      context: { domain: 'host', platform, cwd: '/fixture' },
      origin: { entry: 'coverage-corpus' },
    })
    assert.ok(analysis.operations.length > 0, `${platform}: 应识别删除操作`)
    shapes.push(
      JSON.stringify(analysis.operations.map((op) => ({ action: op.action, recursive: op.recursive, preview: op.preview }))),
    )
  }
  assert.equal(shapes[0], shapes[1], '同一命令在 linux 与 win32 下操作语义应一致')
})
