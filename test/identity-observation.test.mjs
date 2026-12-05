// #11：identity-observation 抽离模块的确定性单测（git-history 分支的预览/非预览与域判定，
// 以及 DESTRUCTIVE 集合）。commonDirFor 注入桩，无真实 I/O。

import assert from 'node:assert/strict'
import test from 'node:test'
import { DESTRUCTIVE, collectIdentities } from '../dist/src/adapter/evidence/identity-observation.js'

const fakeState = () => ({ realPaths: new Map() })
const fakeCtx = (overrides = {}) => ({
  platform: process.platform,
  windows: process.platform === 'win32',
  signal: undefined,
  deadlineAt: Date.now() + 10_000,
  commonDirFor: async () => '/repo/common',
  getSystemTrees: async () => [],
  consume: () => true,
  noteIssue: () => {},
  ...overrides,
})

test('DESTRUCTIVE 仅含破坏性动作', () => {
  for (const action of ['delete', 'move-source', 'git-clean', 'git-restore', 'git-worktree-remove']) {
    assert.ok(DESTRUCTIVE.has(action), `应含 ${action}`)
  }
  assert.equal(DESTRUCTIVE.has('write-content'), false)
  assert.equal(DESTRUCTIVE.has('truncate-content'), false)
})

test('git-history-destroy 预览不记录身份', async () => {
  const identities = []
  await collectIdentities(
    {
      action: 'git-history-destroy',
      target: { kind: 'unknown' },
      context: { domain: 'host', cwd: process.cwd(), platform: process.platform },
      preview: true,
    },
    fakeState(),
    fakeCtx(),
    identities,
  )
  assert.deepEqual(identities, [])
})

test('git-history-destroy 非预览以探测到的公共目录命名身份', async () => {
  const identities = []
  await collectIdentities(
    {
      action: 'git-history-destroy',
      target: { kind: 'unknown' },
      context: { domain: 'host', cwd: process.cwd(), platform: process.platform },
      preview: false,
    },
    fakeState(),
    fakeCtx(),
    identities,
  )
  assert.deepEqual(identities, [{ ruleId: 'catastrophic.git-history', path: '/repo/common', action: 'git-history-destroy' }])
})

test('非 host 域的破坏性删除不产生宿主机身份', async () => {
  const identities = []
  await collectIdentities(
    {
      action: 'delete',
      target: { kind: 'exact', paths: ['/x/a'] },
      context: { domain: 'fs', cwd: '/x', platform: process.platform },
      preview: false,
    },
    fakeState(),
    fakeCtx(),
    identities,
  )
  assert.deepEqual(identities, [])
})
