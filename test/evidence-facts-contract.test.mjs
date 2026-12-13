// #10/#11 事实契约回归：固化“分析事实只读、证据观察分离且冻结”的契约细节。
//
// 覆盖用户要求的判据：
// - 冻结：证据层自身产出的观察结果（inventory/identities/protectedHits/exemptions/
//   issues/operationScopes 含内层数组/operationGitEvidence）深冻结；上游分析事实
//   （operations/candidates/gaps）与外部输入既不冻结也不改写。
// - 关联：operationScopes / operationGitEvidence 按分析操作索引对齐。
// - 重复目标：相同目标出现多次仍是逐索引观测，折不并、不错位。
// - 顺序：观测顺序与分析操作顺序一致。
// - 跨域/条件/来源、不同范围与故障：动态发现的 kind/reason/knownScope/origin 原样转发，
//   各目标形态与“故障/畸形”操作语义不变。
//
// 一律在隔离内存对象上运行，绝不触碰真实数据。

import assert from 'node:assert/strict'
import test from 'node:test'
import { collectEvidence } from '../dist/src/adapter/evidence/index.js'
import { assembleEvidenceSnapshot } from '../dist/src/adapter/evidence/snapshot.js'
import { createInventoryState } from '../dist/src/adapter/evidence/inventory.js'
import { decide } from '../dist/src/core/decision.js'

const hostContext = (cwd) => ({ domain: 'host', cwd, platform: process.platform })

/** 纯装配：验证观察结果深冻结、上游输入不冻结且不被改写。 */
test('装配深冻结观察结果但不冻结/改写上游分析事实与外部输入', () => {
  const state = createInventoryState()
  state.files.push('/work/a')
  const ops = [
    { action: 'delete', target: { kind: 'exact', paths: ['/work/a'] }, context: hostContext('/work'), condition: 'certain', recursive: false, preview: false },
  ]
  const candidates = [{ kind: 'unverified-effect', reason: 'opaque', knownScope: [], origin: { entry: 'x' } }]
  const gaps = [{ kind: 'budget-commands' }]
  const analysis = { status: 'partial', operations: ops, candidates, gaps }
  const extras = {
    identities: [{ ruleId: 'R-03', path: '/work/a', action: 'delete' }],
    protectedHits: [{ path: '/work/a', action: 'delete' }],
    issues: [{ kind: 'git-evidence', reason: 'unknown' }],
    operationScopes: [['/work/a']],
    operationGitEvidence: [false],
    gitRisk: { paths: ['/work/a'], reason: 'ref' },
  }
  const snapshot = assembleEvidenceSnapshot(state, analysis, extras)

  // 观察结果深冻结（含 operationScopes 的内层数组）。
  assert.ok(Object.isFrozen(snapshot.inventory), 'inventory 应冻结')
  assert.ok(Object.isFrozen(snapshot.identities), 'identities 应冻结')
  assert.ok(Object.isFrozen(snapshot.protectedHits), 'protectedHits 应冻结')
  assert.ok(Object.isFrozen(snapshot.exemptions), 'exemptions 应冻结')
  assert.ok(Object.isFrozen(snapshot.issues), 'issues 应冻结')
  assert.ok(Object.isFrozen(snapshot.operationScopes), 'operationScopes 应冻结')
  assert.ok(Object.isFrozen(snapshot.operationScopes[0]), 'operationScopes 内层数组应冻结')
  assert.ok(Object.isFrozen(snapshot.operationGitEvidence), 'operationGitEvidence 应冻结')
  assert.ok(Object.isFrozen(snapshot.gitRisk), 'gitRisk 应冻结')
  assert.throws(() => snapshot.operationScopes[0].push('/evil'), '冻结的内层数组不得被写入')

  // 上游分析事实与外部输入：不冻结、不被改写。快照持有独立数组副本（明晰所有权），
  // 但元素对象仍是上游同一引用（浅拷贝容器，按只读转发，不复制也不冻结元素）。
  assert.ok(!Object.isFrozen(ops), '上游 operations 不应被冻结')
  assert.ok(!Object.isFrozen(ops[0]), '上游 operation 元素不应被冻结')
  assert.ok(!Object.isFrozen(candidates), '上游 candidates 不应被冻结')
  assert.ok(!Object.isFrozen(gaps), '上游 gaps 不应被冻结')
  assert.notEqual(snapshot.operations, ops, 'operations 应为独立数组副本，不与上游共享引用')
  assert.notEqual(snapshot.candidates, candidates, 'candidates 应为独立数组副本')
  assert.notEqual(snapshot.gaps, gaps, 'gaps 应为独立数组副本')
  assert.equal(snapshot.operations[0], ops[0], '元素对象仍为上游同一引用（浅拷贝容器）')
  assert.equal(ops.length, 1)
  assert.equal(candidates[0].reason, 'opaque')
  // 上游对象仍可变（未被冻结）：就地改写不抛错，值随之改变。
  ops[0].action = 'move'
  assert.equal(ops[0].action, 'move', '上游操作对象应保持可变')
})

/** 关联/重复目标/顺序：逐索引观测与分析操作顺序严格对齐，重复目标不折叠。 */
test('逐操作观测按索引对齐，重复目标与顺序不失配', async () => {
  const analysis = {
    status: 'complete',
    operations: [
      { action: 'delete', target: { kind: 'exact', paths: ['/dup/a'] }, context: hostContext('/dup'), condition: 'certain', recursive: false, preview: false },
      { action: 'delete', target: { kind: 'exact', paths: ['/dup/a'] }, context: hostContext('/dup'), condition: 'certain', recursive: false, preview: false },
      { action: 'move', target: { kind: 'exact', paths: ['/dup/b'] }, context: hostContext('/dup'), condition: 'possible', recursive: false, preview: false },
    ],
    candidates: [],
    gaps: [],
  }
  const evidence = await collectEvidence(analysis, { isProtectedPath: () => false })
  assert.equal(evidence.operationScopes.length, analysis.operations.length, '观测数与操作数对齐')
  assert.equal(evidence.operationGitEvidence.length, analysis.operations.length)
  // 顺序：第 2 个操作（/dup/b）的观测恰在索引 2，而不是被前两个重复目标折叠。
  assert.ok(Array.isArray(evidence.operationScopes[2]))
  // 冻结后仍可安全交给判定，判定不改写输入。
  const before = JSON.stringify(evidence.candidates)
  const decision = decide(evidence, {})
  assert.ok(['allow', 'confirm', 'deny'].includes(decision.kind))
  assert.equal(JSON.stringify(evidence.candidates), before, '判定不得改写候选')
})

/** 跨域/条件/来源、不同范围与故障：动态发现原样转发；各目标形态与故障语义不变。 */
test('动态候选（跨域/条件/来源）原样转发；不同目标范围与故障语义不变', async () => {
  const analysis = {
    status: 'fault',
    operations: [
      { action: 'delete', target: { kind: 'subtree', root: '/t', maxDepth: 2 }, context: { domain: 'wsl', cwd: '/t' }, condition: 'possible', recursive: true, preview: false },
      { action: 'read-content', target: { kind: 'pattern', base: '/t', pattern: '*.log', glob: '*.log' }, context: hostContext('/t'), condition: 'certain', recursive: false, preview: false },
      { action: 'delete', target: { kind: 'unknown', reason: 'dynamic operand', knownScope: ['/t/x'] }, context: hostContext('/t'), condition: 'unknown', recursive: 'unknown', preview: false },
    ],
    candidates: [
      { kind: 'dynamic-execution', reason: 'interpreter payload unknown', knownScope: ['/t'], origin: { entry: 'wsl', commandIndex: 1 } },
    ],
    gaps: [{ kind: 'budget-commands' }],
  }
  const evidence = await collectEvidence(analysis, { isProtectedPath: () => false })

  // 故障状态原样转发。
  assert.equal(evidence.analysisStatus, 'fault')
  // 候选保留动态形态与来源（不规范化、不改写）。
  assert.equal(evidence.candidates.length, 1)
  assert.equal(evidence.candidates[0].kind, 'dynamic-execution')
  assert.equal(evidence.candidates[0].origin.entry, 'wsl')
  assert.equal(evidence.candidates[0].origin.commandIndex, 1)
  // 不同目标范围：证据层对每类操作都产出对齐的逐操作观测。
  assert.equal(evidence.operationScopes.length, analysis.operations.length)
  assert.equal(evidence.operationGitEvidence.length, analysis.operations.length)
  // 畸形操作被记为显式故障问题，而不是静默丢弃。
  const malformed = await collectEvidence(
    { status: 'partial', operations: [{ target: { kind: 'exact', paths: ['/x'] } }], candidates: [], gaps: [] },
    { isProtectedPath: () => false },
  )
  assert.ok(malformed.issues.some((issue) => issue.kind === 'malformed-operation'), '缺 action 的操作应记为 malformed-operation')
})

// #11：快照明晰所有权——持有的操作/候选/缺口不与分析结果共享同一可变数组。
// 装配后改动源引用（push/重排/reassign）不得改变快照，判定也不得漂移。
test('装配后改动分析结果源数组引用不改变快照，判定不漂移', () => {
  const state = createInventoryState()
  const op = { action: 'delete', target: { kind: 'exact', paths: ['/work/a'] }, context: hostContext('/work'), condition: 'certain', recursive: false, preview: false }
  const sourceOps = [op]
  const sourceCandidates = [{ kind: 'unverified-effect', reason: 'opaque', knownScope: [], origin: { entry: 'x' } }]
  const sourceGaps = [{ kind: 'budget-commands' }]
  const analysis = { status: 'partial', operations: sourceOps, candidates: sourceCandidates, gaps: sourceGaps }
  const extras = {
    identities: [],
    protectedHits: [],
    issues: [],
    operationScopes: [['/work/a']],
    operationGitEvidence: [false],
    gitRisk: undefined,
  }
  const snapshot = assembleEvidenceSnapshot(state, analysis, extras)

  // 快照持有独立数组容器（不是同一引用）。
  assert.notEqual(snapshot.operations, sourceOps, 'operations 不得与分析结果共享同一数组引用')
  assert.notEqual(snapshot.candidates, sourceCandidates, 'candidates 不得共享同一数组引用')
  assert.notEqual(snapshot.gaps, sourceGaps, 'gaps 不得共享同一数组引用')

  const snapshotShallow = {
    operations: snapshot.operations.map((entry) => entry.action),
    candidates: snapshot.candidates.map((entry) => entry.kind),
    gaps: snapshot.gaps.map((entry) => entry.kind),
  }
  const baseline = decide(
    { analysisStatus: snapshot.analysisStatus, operations: snapshot.operations, candidates: snapshot.candidates, gaps: snapshot.gaps, identities: [], inventory: { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }, protectedHits: [], issues: [] },
    {},
  )

  // 装配后改动源引用：新增、清空、重排、整表替换。
  sourceOps.push({ action: 'delete', target: { kind: 'exact', paths: ['/work/b'] }, condition: 'certain', recursive: false, preview: false })
  sourceOps.reverse()
  sourceCandidates.length = 0
  sourceGaps.push({ kind: 'extra-gap' })
  analysis.operations = []
  analysis.candidates = [{ kind: 'dynamic-execution', reason: 'late', knownScope: [] }]
  analysis.gaps = []

  // 快照未随源引用变化。
  assert.deepEqual(
    { operations: snapshot.operations.map((entry) => entry.action), candidates: snapshot.candidates.map((entry) => entry.kind), gaps: snapshot.gaps.map((entry) => entry.kind) },
    snapshotShallow,
    '改动源引用后快照内容必须保持不变',
  )

  // 判定不漂移：用快照重跑判定，结果与装配时一致。
  const after = decide(
    { analysisStatus: snapshot.analysisStatus, operations: snapshot.operations, candidates: snapshot.candidates, gaps: snapshot.gaps, identities: [], inventory: { kind: 'exact', count: 0, files: [], links: [], directories: [], roots: [], unknown: [] }, protectedHits: [], issues: [] },
    {},
  )
  assert.deepEqual(after, baseline, '改动源引用后判定不得漂移')
})
