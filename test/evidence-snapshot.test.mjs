// #11：EvidenceSnapshot 形状契约回归。验证 collectEvidence 产出的结构化快照字段齐全、
// operationScopes 与分析操作索引对齐、裁决证据部分冻结。使用隔离临时 fixture，绝不触碰真实数据。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { collectEvidence } from '../dist/src/adapter/evidence/index.js'

const hostContext = (cwd) => ({ domain: 'host', cwd, platform: process.platform })

test('collectEvidence 产出字段齐全、对齐且冻结的 EvidenceSnapshot', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gr-evidence-snapshot-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const target = path.join(root, 'a.txt')
  await fs.writeFile(target, 'fixture')

  const analysis = {
    status: 'complete',
    operations: [
      { action: 'delete', target: { kind: 'exact', paths: [target] }, context: hostContext(root), condition: 'certain', recursive: false, preview: false },
    ],
    candidates: [],
    gaps: [],
  }
  const evidence = await collectEvidence(analysis, { isProtectedPath: () => false })

  const requiredKeys = [
    'analysisStatus',
    'operations',
    'candidates',
    'gaps',
    'identities',
    'inventory',
    'protectedHits',
    'exemptions',
    'issues',
    'operationScopes',
    'operationGitEvidence',
  ]
  for (const key of requiredKeys) assert.ok(key in evidence, `快照应含字段 ${key}`)
  assert.equal(evidence.analysisStatus, 'complete')
  assert.equal(evidence.operations.length, 1)
  // 逐操作观测与分析操作索引对齐。
  assert.equal(evidence.operationScopes.length, evidence.operations.length)
  assert.equal(evidence.operationGitEvidence.length, evidence.operations.length)
  // 裁决证据冻结（只读快照）。
  assert.ok(Object.isFrozen(evidence.inventory))
  assert.ok(Object.isFrozen(evidence.identities))
  assert.ok(Object.isFrozen(evidence.operationScopes))
})
