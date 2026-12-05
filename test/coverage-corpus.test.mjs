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
