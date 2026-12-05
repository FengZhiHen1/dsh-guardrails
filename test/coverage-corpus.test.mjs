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

/** Project fact objects to the fields the corpus records (context/origin/condition excluded). */
function projectOperations(operations) {
  return operations.map((operation) => ({
    action: operation.action,
    target: operation.target,
    recursive: operation.recursive,
    preview: operation.preview,
    ...(operation.details ? { details: operation.details } : {}),
  }))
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
  assert.deepEqual(projectOperations(analysis.operations), entry.expect.operations, `${entry.id}: 操作`)
  assert.deepEqual(projectCandidates(analysis.candidates), entry.expect.candidates, `${entry.id}: 候选`)
  assert.deepEqual(gapKinds(analysis), entry.expect.gaps, `${entry.id}: 缺口`)
  // #8：每个用例的最终裁决必为合法风险档位（allow/confirm/deny），不因未列期望而漏检。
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
    assert.ok(entry.expect && typeof entry.expect.status === 'string', `${entry.id}: needs expect.status`)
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

// #8：在既有事实基线之上，额外断言与安全语义相关的执行域、平台、条件与来源，
// 并补充「同一命令跨执行域」对照，说明「无最终裁决期望」用例的适用边界。
test('覆盖语料：操作事实的执行域/平台/条件/来源合法，且同一命令跨执行域事实一致', async () => {
  const KNOWN_DOMAINS = new Set(['host', 'wsl', 'ssh', 'container', 'remote', 'unknown', 'fs'])
  const KNOWN_PLATFORMS = new Set([undefined, 'linux', 'win32', 'darwin'])
  const CONDITIONS = new Set(['certain', 'possible', 'unknown'])
  let withDecision = 0
  let withoutDecision = 0
  for (const entry of corpus) {
    const { analysis } = await evaluate(entry)
    for (const operation of analysis.operations) {
      // 执行域/平台：合法枚举值（合成证据，不涉及真实取证）。
      assert.ok(KNOWN_DOMAINS.has(operation.context?.domain), `${entry.id}: 执行域 ${operation.context?.domain}`)
      assert.ok(KNOWN_PLATFORMS.has(operation.context?.platform), `${entry.id}: 平台 ${operation.context?.platform}`)
      // 条件：固定枚举，绝不出现其它值。
      assert.ok(CONDITIONS.has(operation.condition), `${entry.id}: 条件 ${operation.condition}`)
      // 来源：来自语料入口，且保留 origin 对象。
      assert.equal(operation.origin?.entry, 'coverage-corpus', `${entry.id}: 来源`)
    }
    if (entry.expect.decision) withDecision += 1
    else withoutDecision += 1
  }
  // 无最终裁决期望的用例属于「仅锁定事实/覆盖」的边界：不因此断言放行/确认/拒绝。
  assert.ok(withDecision > 0, '需要带最终裁决期望的用例')
  assert.ok(withoutDecision > 0, '需要记录无最终裁决期望用例的边界')

  // 同一命令跨执行域对照：action/recursive/preview 在各域一致（命令语义不随域变化），
  // 而目标解析按域保守化——宿主机域解析出具体目标，非宿主机域（wsl/ssh/container）
  // 无法静态证明范围，故目标保守记为 unknown（导致确认而非误放行）。
  const text = 'rm -rf /tmp/fixture-target'
  const shapes = []
  for (const domain of ['host', 'wsl', 'ssh', 'container']) {
    const analysis = await analyzer.analyze({
      source: { kind: 'inline', text },
      language: 'bash',
      context: { domain, platform: 'linux', cwd: '/fixture' },
      origin: { entry: 'coverage-corpus' },
    })
    assert.ok(analysis.operations.length > 0, `跨域对照：${domain} 应识别删除操作`)
    for (const operation of analysis.operations) {
      assert.equal(operation.context.domain, domain, `跨域对照：${domain} 上下文`)
      if (domain === 'host') assert.notEqual(operation.target.kind, 'unknown', '宿主机域应解析出具体目标')
      else assert.equal(operation.target.kind, 'unknown', '非宿主机域目标应保守为 unknown')
    }
    shapes.push(JSON.stringify(analysis.operations.map((op) => ({ action: op.action, recursive: op.recursive, preview: op.preview }))))
  }
  for (const shape of shapes) assert.equal(shape, shapes[0], '同一命令跨执行域的操作语义（action/recursive/preview）应一致')
})

// #8：平台不变性——同一命令在 linux/win32 下解析出的操作语义（action/recursive/preview）一致；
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
